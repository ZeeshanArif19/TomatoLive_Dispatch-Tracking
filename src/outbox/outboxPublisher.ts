import { withTransaction } from '../db/pool';
import { publishToDispatchQueue } from '../messaging/rabbitmq';
import { logger } from '../config/logger';

/**
 * Polls pending outbox events using FOR UPDATE SKIP LOCKED and publishes them
 * persistently to RabbitMQ. Guarantees at-least-once delivery without losing
 * dispatch events if the broker is momentarily down.
 */
export async function publishPendingOutboxEvents(batchSize: number = 50): Promise<number> {
  return withTransaction(async (client) => {
    const res = await client.query<{
      id: string;
      event_type: string;
      aggregate_id: string;
      payload: Record<string, unknown>;
      attempts: number;
    }>(
      `SELECT id, event_type, aggregate_id, payload, attempts
       FROM outbox_events
       WHERE status = 'PENDING' AND next_attempt_at <= NOW()
       ORDER BY created_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize]
    );

    if (res.rows.length === 0) {
      return 0;
    }

    let publishedCount = 0;

    for (const evt of res.rows) {
      try {
        await publishToDispatchQueue(evt.id, {
          outbox_id: evt.id,
          event_type: evt.event_type,
          order_id: evt.aggregate_id,
          ...evt.payload,
        });

        await client.query(
          `UPDATE outbox_events
           SET status = 'PUBLISHED', published_at = NOW(), attempts = attempts + 1, last_error = NULL
           WHERE id = $1`,
          [evt.id]
        );
        publishedCount++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const nextAttempts = evt.attempts + 1;
        const backoffSeconds = Math.min(60, Math.pow(2, nextAttempts));

        await client.query(
          `UPDATE outbox_events
           SET attempts = $2,
               last_error = $3,
               status = 'PENDING',
               next_attempt_at = NOW() + ($4 || ' seconds')::interval
           WHERE id = $1`,
          [evt.id, nextAttempts, message, backoffSeconds]
        );
        logger.error(
          { err, outboxId: evt.id, attempts: nextAttempts, retryInSeconds: backoffSeconds },
          'Failed to publish outbox event; scheduled retry with backoff'
        );
      }
    }

    return publishedCount;
  });
}
