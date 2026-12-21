import { query, withTransaction } from '../../db/pool';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { findNearbyOnlineRiders, NearbyRider } from '../../riders/location/riderLocationService';
import { getRedis, REDIS_KEYS } from '../../config/redis';

export interface DispatchResult {
  outcome:
    | 'OFFER_CREATED'
    | 'ALREADY_ASSIGNED'
    | 'OFFER_ALREADY_PENDING'
    | 'ORDER_NOT_DISPATCHABLE'
    | 'NO_ELIGIBLE_RIDERS'
    | 'RETRY_EXHAUSTED';
  orderId: string;
  offerId?: string;
  riderId?: string;
  distanceMeters?: number;
  retryScheduled?: boolean;
}

/**
 * Core concurrency-safe dispatch routine invoked by the RabbitMQ worker.
 *
 * Guarantees:
 * - Order row locked FOR UPDATE so two workers cannot dispatch the same order concurrently.
 * - Checks existing pending offer and active assignment before searching.
 * - Discovers nearby ONLINE riders from Redis GEO (verified against heartbeat timestamp).
 * - Excludes riders who already received an offer for this order.
 * - Locks each candidate rider row FOR UPDATE and checks active capacity reservations
 *   (OFFERED + ACCEPTED) < capacity. DB trigger also enforces this invariant.
 * - Creates offer + capacity reservation atomically in one PostgreSQL transaction.
 */
export async function dispatchOrder(
  orderId: string,
  options?: { overrideRadiusKm?: number; overrideCandidates?: NearbyRider[] }
): Promise<DispatchResult> {
  // 1. Pre-check order state and restaurant coordinates before querying Redis
  const orderCheck = await query<{
    id: string;
    status: string;
    assigned_rider_id: string | null;
    restaurant_lat: number;
    restaurant_lng: number;
  }>(
    `SELECT o.id, o.status, o.assigned_rider_id,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (orderCheck.rowCount === 0) {
    return { outcome: 'ORDER_NOT_DISPATCHABLE', orderId };
  }

  const orderInfo = orderCheck.rows[0];
  if (orderInfo.status !== 'READY') {
    return { outcome: 'ORDER_NOT_DISPATCHABLE', orderId };
  }
  if (orderInfo.assigned_rider_id) {
    return { outcome: 'ALREADY_ASSIGNED', orderId };
  }

  // 2. Discover nearby online riders from Redis GEO (sorted nearest-first)
  const candidates =
    options?.overrideCandidates ??
    (await findNearbyOnlineRiders(
      orderInfo.restaurant_lat,
      orderInfo.restaurant_lng,
      options?.overrideRadiusKm ?? env.DISPATCH_SEARCH_RADIUS_KM,
      50
    ));

  // 3. Transactionally lock order, pick nearest eligible rider with capacity, and create offer + reservation
  const txResult = await withTransaction<DispatchResult>(async (client) => {
    const lockedOrderRes = await client.query<{
      id: string;
      status: string;
      assigned_rider_id: string | null;
    }>(`SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);

    if (lockedOrderRes.rowCount === 0 || lockedOrderRes.rows[0].status !== 'READY') {
      return { outcome: 'ORDER_NOT_DISPATCHABLE', orderId };
    }
    if (lockedOrderRes.rows[0].assigned_rider_id) {
      return { outcome: 'ALREADY_ASSIGNED', orderId };
    }

    // Check if there is already a pending offer for this order
    const pendingRes = await client.query<{ id: string }>(
      `SELECT id FROM rider_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId]
    );
    if (pendingRes.rowCount && pendingRes.rowCount > 0) {
      return { outcome: 'OFFER_ALREADY_PENDING', orderId, offerId: pendingRes.rows[0].id };
    }

    // Exclude riders who already received an offer for this order
    const priorOffersRes = await client.query<{ rider_id: string }>(
      `SELECT DISTINCT rider_id FROM rider_offers WHERE order_id = $1`,
      [orderId]
    );
    const excludedRiders = new Set(priorOffersRes.rows.map((r) => r.rider_id));

    // Upsert dispatch attempt tracker
    const attemptRes = await client.query<{ attempt_count: number }>(
      `INSERT INTO dispatch_attempts (order_id, attempt_count, status, first_dispatched_at)
       VALUES ($1, 1, 'PENDING', NOW())
       ON CONFLICT (order_id) DO UPDATE SET
         attempt_count = dispatch_attempts.attempt_count + 1,
         updated_at = NOW()
       RETURNING attempt_count`,
      [orderId]
    );
    const attemptNumber = attemptRes.rows[0].attempt_count;

    // Iterate nearest-first and atomically reserve capacity on the first eligible rider
    for (const candidate of candidates) {
      if (excludedRiders.has(candidate.riderId)) {
        continue;
      }

      // Lock the candidate rider row; SKIP LOCKED lets competing workers move smoothly to the next rider
      const riderLock = await client.query<{ id: string; capacity: number }>(
        `SELECT id, capacity FROM riders WHERE id = $1 FOR UPDATE SKIP LOCKED`,
        [candidate.riderId]
      );
      if (riderLock.rowCount === 0) {
        continue;
      }

      const rider = riderLock.rows[0];
      const activeRes = await client.query<{ active_count: string }>(
        `SELECT COUNT(*)::text AS active_count
         FROM rider_capacity_reservations
         WHERE rider_id = $1 AND status IN ('OFFERED', 'ACCEPTED')`,
        [rider.id]
      );
      const activeCount = Number(activeRes.rows[0].active_count);

      if (activeCount >= rider.capacity) {
        continue;
      }

      // Create the pending offer with DB-authoritative 30s expiration
      const offerRes = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO rider_offers (order_id, rider_id, status, distance_meters, attempt_number, expires_at)
         VALUES ($1, $2, 'PENDING', $3, $4, NOW() + ($5 || ' seconds')::interval)
         RETURNING id, expires_at`,
        [orderId, rider.id, candidate.distanceMeters, attemptNumber, env.OFFER_TTL_SECONDS]
      );
      const offer = offerRes.rows[0];

      // Reserve one capacity slot atomically (trigger double-checks invariant)
      await client.query(
        `INSERT INTO rider_capacity_reservations (order_id, rider_id, offer_id, status)
         VALUES ($1, $2, $3, 'OFFERED')`,
        [orderId, rider.id, offer.id]
      );

      await client.query(
        `UPDATE dispatch_attempts SET status = 'OFFERED', next_retry_at = NULL, last_error = NULL, updated_at = NOW()
         WHERE order_id = $1`,
        [orderId]
      );

      return {
        outcome: 'OFFER_CREATED',
        orderId,
        offerId: offer.id,
        riderId: rider.id,
        distanceMeters: candidate.distanceMeters,
      };
    }

    // No eligible rider found — record delay evidence and schedule bounded backoff retry via outbox
    await client.query(
      `INSERT INTO delay_events (order_id, category, description, source, metadata)
       VALUES ($1, 'RIDER_UNAVAILABLE', $2, 'dispatch_worker', $3::jsonb)`,
      [
        orderId,
        `No eligible online rider with available capacity found on attempt ${attemptNumber}`,
        JSON.stringify({ attempt: attemptNumber, candidatesChecked: candidates.length }),
      ]
    );

    if (attemptNumber >= env.DISPATCH_MAX_RETRIES) {
      await client.query(
        `UPDATE dispatch_attempts
         SET status = 'EXHAUSTED', last_error = 'No eligible riders after max retries', updated_at = NOW()
         WHERE order_id = $1`,
        [orderId]
      );
      return { outcome: 'RETRY_EXHAUSTED', orderId, retryScheduled: false };
    }

    const backoffMs = env.DISPATCH_RETRY_BASE_MS * Math.pow(2, attemptNumber - 1);
    await client.query(
      `UPDATE dispatch_attempts
       SET status = 'PENDING',
           next_retry_at = NOW() + ($2 || ' milliseconds')::interval,
           last_error = 'No eligible riders available',
           updated_at = NOW()
       WHERE order_id = $1`,
      [orderId, backoffMs]
    );

    await client.query(
      `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload, next_attempt_at)
       VALUES ('ORDER_DISPATCH_RETRY', 'ORDER', $1, $2::jsonb, NOW() + ($3 || ' milliseconds')::interval)`,
      [
        orderId,
        JSON.stringify({ order_id: orderId, attempt: attemptNumber + 1 }),
        backoffMs,
      ]
    );

    return { outcome: 'NO_ELIGIBLE_RIDERS', orderId, retryScheduled: true };
  });

  if (txResult.outcome === 'OFFER_CREATED') {
    logger.info(
      {
        orderId,
        offerId: txResult.offerId,
        riderId: txResult.riderId,
        distanceMeters: txResult.distanceMeters,
      },
      'Dispatched offer to nearest eligible rider'
    );
    try {
      await getRedis().publish(
        REDIS_KEYS.orderTrackChannel(orderId),
        JSON.stringify({
          type: 'offer_created',
          order_id: orderId,
          offer_id: txResult.offerId,
          rider_id: txResult.riderId,
          timestamp: new Date().toISOString(),
        })
      );
    } catch {
      // non-fatal
    }
  }

  return txResult;
}
