import { query, withTransaction } from '../../db/pool';
import { Errors } from '../../common/errors/AppError';
import { getRedis, REDIS_KEYS } from '../../config/redis';
import { logger } from '../../config/logger';

export interface PendingOfferSummary {
  offer_id: string;
  order_id: string;
}

/**
 * Lists currently active (PENDING and unexpired according to PostgreSQL NOW()) offers for a rider.
 * Exact required shape: [{ offer_id, order_id }]
 */
export async function getPendingOffersForRider(riderId: string): Promise<PendingOfferSummary[]> {
  const res = await query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id
     FROM rider_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );
  return res.rows;
}

/**
 * Atomically accepts a rider offer.
 *
 * Race safety:
 * - Locks the rider_offers row FOR UPDATE (serializes against expiration worker).
 * - Checks expires_at > NOW() using PostgreSQL's authoritative clock.
 * - Locks the orders row FOR UPDATE and confirms no active assignment exists.
 * - Transitions reservation from OFFERED -> ACCEPTED (consuming NO extra capacity slot).
 * - Inserts rider_assignments (ACTIVE) protected by partial UNIQUE index on order_id.
 * - Late or stale acceptances return HTTP 409 Conflict.
 */
export async function acceptOffer(
  riderId: string,
  offerId: string
): Promise<{
  offer_id: string;
  order_id: string;
  rider_id: string;
  assignment_id: string;
  status: 'ACCEPTED';
}> {
  const result = await withTransaction(async (client) => {
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      is_expired: boolean;
    }>(
      `SELECT id, order_id, rider_id, status, (expires_at <= NOW()) AS is_expired
       FROM rider_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );

    if (offerRes.rowCount === 0) {
      throw Errors.notFound('Offer not found', 'OFFER_NOT_FOUND');
    }

    const offer = offerRes.rows[0];
    if (offer.rider_id !== riderId) {
      throw Errors.forbidden('This offer does not belong to you', 'OFFER_FORBIDDEN');
    }

    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.is_expired)) {
      if (offer.status === 'PENDING') {
        // Lazily finalize expiration + release capacity once and COMMIT before returning 409
        await client.query(
          `UPDATE rider_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
          [offer.id]
        );
        await client.query(
          `UPDATE rider_capacity_reservations SET status = 'EXPIRED', updated_at = NOW()
           WHERE offer_id = $1 AND status = 'OFFERED'`,
          [offer.id]
        );
        await client.query(
          `INSERT INTO delay_events (order_id, category, description, source, metadata)
           VALUES ($1, 'RIDER_ASSIGNMENT_DELAY', $2, 'accept_offer_lazy_expire', $3::jsonb)`,
          [
            offer.order_id,
            `Rider offer ${offer.id} had already expired when acceptance was attempted`,
            JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id }),
          ]
        );
        await client.query(
          `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
           VALUES ('ORDER_DISPATCH_RETRY', 'ORDER', $1, $2::jsonb)`,
          [offer.order_id, JSON.stringify({ order_id: offer.order_id, reason: 'offer_expired_on_accept' })]
        );
      }
      return {
        expired: true as const,
        offer_id: offer.id,
        order_id: offer.order_id,
        rider_id: riderId,
      };
    }

    if (offer.status !== 'PENDING') {
      throw Errors.conflict(`Offer is already ${offer.status}`, 'OFFER_NOT_PENDING', {
        status: offer.status,
      });
    }

    // Lock order and verify still assignable
    const orderRes = await client.query<{
      id: string;
      status: string;
      assigned_rider_id: string | null;
    }>(`SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE`, [offer.order_id]);

    if (orderRes.rowCount === 0) {
      throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const order = orderRes.rows[0];

    if (order.status !== 'READY' && order.status !== 'ACCEPTED') {
      throw Errors.conflict(`Order is no longer available for assignment (status: ${order.status})`, 'ORDER_NOT_ASSIGNABLE');
    }
    if (order.assigned_rider_id) {
      throw Errors.conflict('Order has already been assigned to a rider', 'ORDER_ALREADY_ASSIGNED');
    }

    // Transition offer PENDING -> ACCEPTED
    await client.query(
      `UPDATE rider_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
      [offer.id]
    );

    // Transition capacity reservation OFFERED -> ACCEPTED (same slot, no extra capacity consumed)
    const resUpdate = await client.query(
      `UPDATE rider_capacity_reservations
       SET status = 'ACCEPTED', updated_at = NOW()
       WHERE offer_id = $1 AND status = 'OFFERED'`,
      [offer.id]
    );
    if (resUpdate.rowCount === 0) {
      throw Errors.conflict('Capacity reservation for this offer is no longer active', 'RESERVATION_NOT_ACTIVE');
    }

    // Create authoritative active assignment (guarded by partial UNIQUE index on order_id)
    const assignRes = await client.query<{ id: string }>(
      `INSERT INTO rider_assignments (order_id, rider_id, offer_id, status)
       VALUES ($1, $2, $3, 'ACTIVE')
       RETURNING id`,
      [offer.order_id, riderId, offer.id]
    );

    await client.query(
      `UPDATE orders SET assigned_rider_id = $1, updated_at = NOW() WHERE id = $2`,
      [riderId, offer.order_id]
    );

    await client.query(
      `UPDATE dispatch_attempts SET status = 'ASSIGNED', assigned_at = NOW(), next_retry_at = NULL, updated_at = NOW()
       WHERE order_id = $1`,
      [offer.order_id]
    );

    return {
      expired: false as const,
      offer_id: offer.id,
      order_id: offer.order_id,
      rider_id: riderId,
      assignment_id: assignRes.rows[0].id,
      status: 'ACCEPTED' as const,
    };
  });

  if (result.expired) {
    throw Errors.conflict('This offer has expired and can no longer be accepted', 'OFFER_EXPIRED');
  }

  try {
    await getRedis().publish(
      REDIS_KEYS.orderTrackChannel(result.order_id),
      JSON.stringify({
        type: 'rider_assigned',
        order_id: result.order_id,
        rider_id: riderId,
        offer_id: result.offer_id,
        assignment_id: result.assignment_id,
        timestamp: new Date().toISOString(),
      })
    );
  } catch (err) {
    logger.warn({ err, orderId: result.order_id }, 'Failed to publish rider_assigned event');
  }

  return result;
}

/**
 * Rejects a pending offer, releases its capacity reservation exactly once,
 * and enqueues a retry outbox event so the next eligible rider receives the order.
 */
export async function rejectOffer(
  riderId: string,
  offerId: string
): Promise<{ offer_id: string; order_id: string; status: 'REJECTED' }> {
  const result = await withTransaction(async (client) => {
    const offerRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
      status: string;
      is_expired: boolean;
    }>(
      `SELECT id, order_id, rider_id, status, (expires_at <= NOW()) AS is_expired
       FROM rider_offers WHERE id = $1 FOR UPDATE`,
      [offerId]
    );

    if (offerRes.rowCount === 0) {
      throw Errors.notFound('Offer not found', 'OFFER_NOT_FOUND');
    }
    const offer = offerRes.rows[0];
    if (offer.rider_id !== riderId) {
      throw Errors.forbidden('This offer does not belong to you', 'OFFER_FORBIDDEN');
    }
    if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.is_expired)) {
      if (offer.status === 'PENDING') {
        await client.query(
          `UPDATE rider_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
          [offer.id]
        );
        await client.query(
          `UPDATE rider_capacity_reservations SET status = 'EXPIRED', updated_at = NOW()
           WHERE offer_id = $1 AND status = 'OFFERED'`,
          [offer.id]
        );
        await client.query(
          `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
           VALUES ('ORDER_DISPATCH_RETRY', 'ORDER', $1, $2::jsonb)`,
          [offer.order_id, JSON.stringify({ order_id: offer.order_id, reason: 'offer_expired_on_reject' })]
        );
      }
      return { expired: true as const, offer_id: offer.id, order_id: offer.order_id };
    }
    if (offer.status !== 'PENDING') {
      throw Errors.conflict(`Offer is already ${offer.status}`, 'OFFER_NOT_PENDING');
    }

    await client.query(
      `UPDATE rider_offers SET status = 'REJECTED', responded_at = NOW() WHERE id = $1`,
      [offer.id]
    );
    await client.query(
      `UPDATE rider_capacity_reservations SET status = 'RELEASED', updated_at = NOW()
       WHERE offer_id = $1 AND status = 'OFFERED'`,
      [offer.id]
    );
    await client.query(
      `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
       VALUES ('ORDER_DISPATCH_RETRY', 'ORDER', $1, $2::jsonb)`,
      [offer.order_id, JSON.stringify({ order_id: offer.order_id, reason: 'offer_rejected' })]
    );

    return { expired: false as const, offer_id: offer.id, order_id: offer.order_id, status: 'REJECTED' as const };
  });

  if (result.expired) {
    throw Errors.conflict('This offer has already expired', 'OFFER_EXPIRED');
  }

  return { offer_id: result.offer_id, order_id: result.order_id, status: result.status };
}

/**
 * Database-backed expiration worker sweep.
 * Uses FOR UPDATE SKIP LOCKED so multiple workers never double-expire or double-release.
 */
export async function expirePendingOffers(batchSize: number = 50): Promise<number> {
  return withTransaction(async (client) => {
    const expiredRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
    }>(
      `SELECT id, order_id, rider_id
       FROM rider_offers
       WHERE status = 'PENDING' AND expires_at <= NOW()
       ORDER BY expires_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [batchSize]
    );

    if (expiredRes.rows.length === 0) {
      return 0;
    }

    for (const offer of expiredRes.rows) {
      await client.query(
        `UPDATE rider_offers SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1 AND status = 'PENDING'`,
        [offer.id]
      );
      await client.query(
        `UPDATE rider_capacity_reservations SET status = 'EXPIRED', updated_at = NOW()
         WHERE offer_id = $1 AND status = 'OFFERED'`,
        [offer.id]
      );
      await client.query(
        `INSERT INTO delay_events (order_id, category, description, source, metadata)
         VALUES ($1, 'RIDER_ASSIGNMENT_DELAY', $2, 'expiration_worker', $3::jsonb)`,
        [
          offer.order_id,
          `Rider offer ${offer.id} expired without response`,
          JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id }),
        ]
      );
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
         VALUES ('ORDER_DISPATCH_RETRY', 'ORDER', $1, $2::jsonb)`,
        [offer.order_id, JSON.stringify({ order_id: offer.order_id, reason: 'offer_expired' })]
      );
    }

    logger.info({ expiredCount: expiredRes.rows.length }, 'Expired pending rider offers');
    return expiredRes.rows.length;
  });
}
