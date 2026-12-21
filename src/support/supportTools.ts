import { query } from '../db/pool';
import { env } from '../config/env';
import { centsToAmount } from '../utils/money';
import { calculateEta } from '../utils/geo';
import { getRiderLocation } from '../riders/location/riderLocationService';
import { classifyOrderDelay } from './delayClassifier';

export async function toolGetOrderStatus(orderId: string) {
  const res = await query<{
    id: string;
    status: string;
    payment_status: string;
    total_cents: string;
    assigned_rider_id: string | null;
    updated_at: Date;
  }>(
    `SELECT id, status, payment_status, total_cents, assigned_rider_id, updated_at
     FROM orders WHERE id = $1`,
    [orderId]
  );
  if (res.rowCount === 0) {
    return { found: false, order_id: orderId };
  }
  const o = res.rows[0];
  return {
    found: true,
    order_id: o.id,
    status: o.status,
    payment_status: o.payment_status,
    total: centsToAmount(o.total_cents),
    assigned_rider_id: o.assigned_rider_id,
    updated_at: new Date(o.updated_at).toISOString(),
  };
}

export async function toolGetRiderLocation(orderId: string) {
  const res = await query<{ assigned_rider_id: string | null }>(
    `SELECT assigned_rider_id FROM orders WHERE id = $1`,
    [orderId]
  );
  if (res.rowCount === 0) {
    return { found: false, order_id: orderId, available: false };
  }
  const riderId = res.rows[0].assigned_rider_id;
  if (!riderId) {
    return { found: true, order_id: orderId, available: false, reason: 'No rider assigned yet' };
  }
  const loc = await getRiderLocation(riderId);
  if (!loc) {
    return { found: true, order_id: orderId, rider_id: riderId, available: false, reason: 'Rider location unavailable' };
  }
  return {
    found: true,
    order_id: orderId,
    rider_id: riderId,
    available: true,
    lat: loc.lat,
    lng: loc.lng,
    is_online: loc.isOnline,
    last_heartbeat_at: new Date(loc.lastHeartbeatMs).toISOString(),
  };
}

export async function toolCalculateOrderEta(orderId: string) {
  const res = await query<{
    id: string;
    status: string;
    assigned_rider_id: string | null;
    restaurant_lat: number;
    restaurant_lng: number;
    delivery_lat: number;
    delivery_lng: number;
  }>(
    `SELECT o.id, o.status, o.assigned_rider_id, o.delivery_lat, o.delivery_lng,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );
  if (res.rowCount === 0) {
    return { found: false, order_id: orderId };
  }
  const o = res.rows[0];
  const loc = o.assigned_rider_id ? await getRiderLocation(o.assigned_rider_id) : null;
  const eta = calculateEta({
    orderStatus: o.status,
    riderLat: loc?.lat,
    riderLng: loc?.lng,
    restaurantLat: o.restaurant_lat,
    restaurantLng: o.restaurant_lng,
    deliveryLat: o.delivery_lat,
    deliveryLng: o.delivery_lng,
    avgSpeedKmh: env.AVG_RIDER_SPEED_KMH,
    roadFactor: env.ROAD_DISTANCE_FACTOR,
  });
  return { found: true, order_id: orderId, status: o.status, eta };
}

export async function toolGetOrderTimeline(orderId: string) {
  const res = await query<{
    from_status: string | null;
    to_status: string;
    changed_by_role: string | null;
    reason: string | null;
    created_at: Date;
  }>(
    `SELECT from_status, to_status, changed_by_role, reason, created_at
     FROM order_status_history
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );
  return {
    order_id: orderId,
    events: res.rows.map((r) => ({
      from_status: r.from_status,
      to_status: r.to_status,
      role: r.changed_by_role,
      reason: r.reason,
      timestamp: new Date(r.created_at).toISOString(),
    })),
  };
}

export async function toolGetDelayEvents(orderId: string) {
  const classification = await classifyOrderDelay(orderId);
  if (!classification) {
    return { found: false, order_id: orderId };
  }
  return { found: true, ...classification };
}
