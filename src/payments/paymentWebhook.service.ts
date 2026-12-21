import { z } from 'zod';
import { withTransaction } from '../db/pool';
import { env } from '../config/env';
import { Errors } from '../common/errors/AppError';
import { sha256Hex, verifyWebhookSignature } from '../utils/crypto';
import { amountToCents, centsToAmount } from '../utils/money';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().nonnegative(),
  }),
});

export interface WebhookProcessResult {
  received: true;
  duplicate: boolean;
  event_id: string;
  order_id: string;
  payment_status: string;
}

export async function processPaymentWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined
): Promise<WebhookProcessResult> {
  // 1. Verify HMAC-SHA256 signature on exact raw bytes with constant-time comparison
  const verification = verifyWebhookSignature(
    env.PAYMENT_WEBHOOK_SECRET,
    rawBody,
    signatureHeader,
    env.WEBHOOK_TOLERANCE_SECONDS
  );

  if (!verification.valid) {
    const message =
      verification.reason === 'STALE_TIMESTAMP'
        ? 'Webhook signature timestamp is outside allowed tolerance'
        : verification.reason === 'MISSING_HEADER'
          ? 'Missing X-Signature header'
          : 'Invalid webhook signature';
    throw Errors.unauthorized(message, `WEBHOOK_${verification.reason ?? 'INVALID_SIGNATURE'}`);
  }

  // 2. Parse and validate JSON payload
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw Errors.badRequest('Malformed webhook JSON body', 'INVALID_JSON');
  }

  const parsed = paymentWebhookSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw Errors.badRequest('Invalid webhook payload schema', 'INVALID_WEBHOOK_PAYLOAD', {
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }

  const event = parsed.data;
  const amountCents = amountToCents(event.data.amount);
  const payloadHash = sha256Hex(rawBody);

  return withTransaction(async (client) => {
    // 3. Persist event ID atomically for strict replay protection
    const evtInsert = await client.query<{ id: string }>(
      `INSERT INTO payment_webhook_events (event_id, event_type, order_id, amount_cents, payload_hash, status)
       VALUES ($1, $2, $3, $4, $5, 'PROCESSED')
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [event.id, event.type, event.data.order_id, amountCents.toString(), payloadHash]
    );

    if (evtInsert.rowCount === 0) {
      // Already processed event — idempotent no-op
      const orderRes = await client.query<{ payment_status: string }>(
        `SELECT payment_status FROM orders WHERE id = $1`,
        [event.data.order_id]
      );
      return {
        received: true,
        duplicate: true,
        event_id: event.id,
        order_id: event.data.order_id,
        payment_status: orderRes.rows[0]?.payment_status ?? 'UNKNOWN',
      };
    }

    // 4. Lock order and verify existence & exact monetary amount
    const orderRes = await client.query<{
      id: string;
      total_cents: string;
      payment_status: string;
    }>(`SELECT id, total_cents, payment_status FROM orders WHERE id = $1 FOR UPDATE`, [
      event.data.order_id,
    ]);

    if (orderRes.rowCount === 0) {
      throw Errors.notFound('Referenced order not found', 'ORDER_NOT_FOUND');
    }

    const order = orderRes.rows[0];
    const orderTotalCents = BigInt(order.total_cents);

    if (amountCents !== orderTotalCents) {
      throw Errors.unprocessable(
        `Payment amount mismatch: expected ${centsToAmount(orderTotalCents)}, received ${centsToAmount(amountCents)}`,
        'PAYMENT_AMOUNT_MISMATCH',
        {
          expected: centsToAmount(orderTotalCents),
          received: centsToAmount(amountCents),
        }
      );
    }

    const newPaymentStatus = event.type === 'payment.succeeded' ? 'SUCCEEDED' : 'FAILED';

    // Avoid regressing a SUCCEEDED payment on a late failed event
    const effectiveStatus =
      order.payment_status === 'SUCCEEDED' ? 'SUCCEEDED' : newPaymentStatus;

    await client.query(
      `UPDATE orders SET payment_status = $1, updated_at = NOW() WHERE id = $2`,
      [effectiveStatus, order.id]
    );

    await client.query(
      `INSERT INTO payments (order_id, amount_cents, status, provider_event_id, paid_at, updated_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $3 = 'SUCCEEDED' THEN NOW() ELSE NULL END, NOW())
       ON CONFLICT (order_id) DO UPDATE SET
         status = CASE WHEN payments.status = 'SUCCEEDED' THEN 'SUCCEEDED' ELSE EXCLUDED.status END,
         provider_event_id = COALESCE(payments.provider_event_id, EXCLUDED.provider_event_id),
         paid_at = COALESCE(payments.paid_at, EXCLUDED.paid_at),
         updated_at = NOW()`,
      [order.id, amountCents.toString(), effectiveStatus, event.id]
    );

    return {
      received: true,
      duplicate: false,
      event_id: event.id,
      order_id: order.id,
      payment_status: effectiveStatus,
    };
  });
}
