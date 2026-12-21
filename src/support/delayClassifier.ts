import { query } from '../db/pool';
import { DelayCategory } from '../common/types';

export interface DelayClassificationResult {
  order_id: string;
  classification: DelayCategory;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  reason: string;
  supporting_events: Array<{
    id: string;
    source: string;
    timestamp: string;
    detail: string;
  }>;
}

export interface DelayClassificationInput {
  orderId: string;
  status: string;
  acceptedAt: Date | null;
  readyAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  delayEvents: Array<{
    id: string;
    category: DelayCategory;
    description: string;
    source: string;
    created_at: Date;
  }>;
}

/**
 * Pure deterministic delay classifier grounded strictly in recorded timestamps and events.
 * Never infers traffic, weather, or customer behavior without recorded evidence.
 */
export function classifyOrderDelayFromData(input: DelayClassificationInput): DelayClassificationResult {
  const { orderId, acceptedAt, readyAt, pickedUpAt, deliveredAt, delayEvents } = input;

  // 1. Check explicit recorded delay events first (strongest evidence)
  if (delayEvents.length > 0) {
    const latest = delayEvents[delayEvents.length - 1];
    return {
      order_id: orderId,
      classification: latest.category,
      confidence: 'HIGH',
      reason: latest.description,
      supporting_events: delayEvents.map((e) => ({
        id: e.id,
        source: e.source,
        timestamp: new Date(e.created_at).toISOString(),
        detail: e.description,
      })),
    };
  }

  // 2. Check recorded prep duration (ACCEPTED -> READY > 25 mins)
  if (acceptedAt && readyAt) {
    const prepMinutes = (new Date(readyAt).getTime() - new Date(acceptedAt).getTime()) / 60000;
    if (prepMinutes > 25) {
      return {
        order_id: orderId,
        classification: 'RESTAURANT_PREPARATION_DELAY',
        confidence: 'MEDIUM',
        reason: `Restaurant preparation took ${Math.round(prepMinutes)} minutes between acceptance and ready state.`,
        supporting_events: [
          {
            id: `accepted-${orderId}`,
            source: 'orders.accepted_at',
            timestamp: new Date(acceptedAt).toISOString(),
            detail: 'Order accepted by restaurant',
          },
          {
            id: `ready-${orderId}`,
            source: 'orders.ready_at',
            timestamp: new Date(readyAt).toISOString(),
            detail: 'Order marked ready by restaurant',
          },
        ],
      };
    }
  }

  // 3. Check assignment/pickup duration (READY -> PICKED_UP > 15 mins)
  if (readyAt && pickedUpAt) {
    const waitMinutes = (new Date(pickedUpAt).getTime() - new Date(readyAt).getTime()) / 60000;
    if (waitMinutes > 15) {
      return {
        order_id: orderId,
        classification: 'RIDER_ASSIGNMENT_DELAY',
        confidence: 'MEDIUM',
        reason: `Pickup took ${Math.round(waitMinutes)} minutes after the order was marked ready.`,
        supporting_events: [
          {
            id: `ready-${orderId}`,
            source: 'orders.ready_at',
            timestamp: new Date(readyAt).toISOString(),
            detail: 'Order marked ready',
          },
          {
            id: `picked-${orderId}`,
            source: 'orders.picked_up_at',
            timestamp: new Date(pickedUpAt).toISOString(),
            detail: 'Order picked up by rider',
          },
        ],
      };
    }
  }

  // 4. Check delivery leg duration (PICKED_UP -> DELIVERED > 40 mins)
  if (pickedUpAt && deliveredAt) {
    const deliveryMinutes = (new Date(deliveredAt).getTime() - new Date(pickedUpAt).getTime()) / 60000;
    if (deliveryMinutes > 40) {
      return {
        order_id: orderId,
        classification: 'DELIVERY_DELAY',
        confidence: 'MEDIUM',
        reason: `Delivery transit took ${Math.round(deliveryMinutes)} minutes from pickup to dropoff.`,
        supporting_events: [
          {
            id: `picked-${orderId}`,
            source: 'orders.picked_up_at',
            timestamp: new Date(pickedUpAt).toISOString(),
            detail: 'Order picked up',
          },
          {
            id: `delivered-${orderId}`,
            source: 'orders.delivered_at',
            timestamp: new Date(deliveredAt).toISOString(),
            detail: 'Order delivered',
          },
        ],
      };
    }
  }

  return {
    order_id: orderId,
    classification: 'UNKNOWN',
    confidence: 'LOW',
    reason: 'No recorded delay events or threshold breaches found for this order.',
    supporting_events: [],
  };
}

export async function classifyOrderDelay(orderId: string): Promise<DelayClassificationResult | null> {
  const orderRes = await query<{
    id: string;
    status: string;
    accepted_at: Date | null;
    ready_at: Date | null;
    picked_up_at: Date | null;
    delivered_at: Date | null;
  }>(
    `SELECT id, status, accepted_at, ready_at, picked_up_at, delivered_at
     FROM orders WHERE id = $1`,
    [orderId]
  );

  if (orderRes.rowCount === 0) {
    return null;
  }

  const eventsRes = await query<{
    id: string;
    category: DelayCategory;
    description: string;
    source: string;
    created_at: Date;
  }>(
    `SELECT id, category, description, source, created_at
     FROM delay_events
     WHERE order_id = $1
     ORDER BY created_at ASC`,
    [orderId]
  );

  const order = orderRes.rows[0];
  return classifyOrderDelayFromData({
    orderId: order.id,
    status: order.status,
    acceptedAt: order.accepted_at,
    readyAt: order.ready_at,
    pickedUpAt: order.picked_up_at,
    deliveredAt: order.delivered_at,
    delayEvents: eventsRes.rows,
  });
}

export async function getAggregatedDelayStats(): Promise<
  Array<{ category: string; count: number }>
> {
  const res = await query<{ category: string; count: string }>(
    `SELECT category, COUNT(*)::text AS count
     FROM delay_events
     GROUP BY category
     ORDER BY COUNT(*) DESC`
  );
  return res.rows.map((r) => ({ category: r.category, count: Number(r.count) }));
}
