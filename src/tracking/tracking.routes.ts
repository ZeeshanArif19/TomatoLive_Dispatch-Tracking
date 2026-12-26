import { Router } from 'express';
import Redis from 'ioredis';
import { query } from '../db/pool';
import { env } from '../config/env';
import { logger } from '../config/logger';
import { REDIS_KEYS } from '../config/redis';
import { authenticate } from '../common/middleware/auth';
import { Errors } from '../common/errors/AppError';
import { authorizeOrderRead } from '../orders/services/orderService';
import { OrderRow } from '../orders/repositories/orderMapper';
import { getRiderLocation } from '../riders/location/riderLocationService';
import { calculateEta } from '../utils/geo';

export const trackingRouter = Router();

/**
 * GET /api/orders/:id/track
 * Server-Sent Events (SSE) stream backed by Redis Pub/Sub for multi-instance fan-out.
 */
trackingRouter.get('/:id/track', authenticate, async (req, res, next) => {
  const orderId = String(req.params.id);
  let subscriber: Redis | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const channel = REDIS_KEYS.orderTrackChannel(orderId);
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (subscriber) {
      const sub = subscriber;
      subscriber = null;
      sub.unsubscribe(channel).catch(() => {});
      sub.quit().catch(() => {});
    }
  };

  try {
    const orderRes = await query<
      OrderRow & { restaurant_lat: number; restaurant_lng: number }
    >(
      `SELECT o.*, r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1`,
      [orderId]
    );

    if (orderRes.rowCount === 0) {
      throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    const order = orderRes.rows[0];
    authorizeOrderRead(req.user!, order);

    // Prepare SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // Register close handlers BEFORE awaiting Redis subscription to prevent leaks on early disconnect
    req.on('close', cleanup);
    res.on('close', cleanup);

    const writeEvent = (eventName: string, data: Record<string, unknown>) => {
      if (closed) return;
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Send initial snapshot immediately
    const riderLoc = order.assigned_rider_id
      ? await getRiderLocation(order.assigned_rider_id)
      : null;

    const eta = calculateEta({
      orderStatus: order.status,
      riderLat: riderLoc?.lat,
      riderLng: riderLoc?.lng,
      restaurantLat: order.restaurant_lat,
      restaurantLng: order.restaurant_lng,
      deliveryLat: order.delivery_lat,
      deliveryLng: order.delivery_lng,
      avgSpeedKmh: env.AVG_RIDER_SPEED_KMH,
      roadFactor: env.ROAD_DISTANCE_FACTOR,
    });

    writeEvent('snapshot', {
      order_id: order.id,
      status: order.status,
      assigned_rider_id: order.assigned_rider_id,
      location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng, is_online: riderLoc.isOnline } : null,
      eta,
      timestamp: new Date().toISOString(),
    });

    if (closed) return;

    // Dedicated Redis Pub/Sub connection for this SSE stream (cleaned up on close)
    const sub = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
    sub.on('error', (err) => {
      logger.warn({ err, orderId }, 'SSE Redis subscriber error');
    });
    subscriber = sub;

    await sub.subscribe(channel);
    if (closed) {
      cleanup();
      return;
    }

    sub.on('message', (_ch, message) => {
      try {
        const parsed = JSON.parse(message) as { type?: string };
        writeEvent(parsed.type ?? 'update', parsed);
      } catch {
        writeEvent('update', { raw: message });
      }
    });

    // Keep-alive comment every 15s to prevent idle proxy timeouts
    heartbeatTimer = setInterval(() => {
      if (closed) return;
      res.write(': keep-alive\n\n');
    }, 15000);
  } catch (err) {
    cleanup();
    next(err);
  }
});
