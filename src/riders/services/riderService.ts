import { query } from '../../db/pool';
import { getRedis, REDIS_KEYS } from '../../config/redis';
import { env } from '../../config/env';
import { calculateEta } from '../../utils/geo';
import { logger } from '../../config/logger';
import { updateRiderLocation } from '../location/riderLocationService';

/**
 * Ingests a rider location ping into Redis GEO + heartbeat and broadcasts
 * live tracking + ETA updates to all active orders assigned to this rider.
 */
export async function handleRiderLocationPing(
  riderId: string,
  lat: number,
  lng: number
): Promise<{ rider_id: string; lat: number; lng: number; updated_at: string; online: true }> {
  const saved = await updateRiderLocation({ riderId, lat, lng });

  // Broadcast to Redis Pub/Sub for any active assigned orders (non-blocking best-effort)
  try {
    const activeOrders = await query<{
      id: string;
      status: string;
      restaurant_lat: number;
      restaurant_lng: number;
      delivery_lat: number;
      delivery_lng: number;
    }>(
      `SELECT o.id, o.status, o.delivery_lat, o.delivery_lng,
              r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.assigned_rider_id = $1
         AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
      [riderId]
    );

    if (activeOrders.rows.length > 0) {
      const redis = getRedis();
      const pipeline = redis.pipeline();
      for (const order of activeOrders.rows) {
        const eta = calculateEta({
          orderStatus: order.status,
          riderLat: lat,
          riderLng: lng,
          restaurantLat: order.restaurant_lat,
          restaurantLng: order.restaurant_lng,
          deliveryLat: order.delivery_lat,
          deliveryLng: order.delivery_lng,
          avgSpeedKmh: env.AVG_RIDER_SPEED_KMH,
          roadFactor: env.ROAD_DISTANCE_FACTOR,
        });
        pipeline.publish(
          REDIS_KEYS.orderTrackChannel(order.id),
          JSON.stringify({
            type: 'location',
            order_id: order.id,
            rider_id: riderId,
            status: order.status,
            location: { lat, lng },
            eta,
            timestamp: saved.updatedAt,
          })
        );
      }
      await pipeline.exec();
    }
  } catch (err) {
    logger.warn({ err, riderId }, 'Failed to broadcast rider location update');
  }

  return {
    rider_id: saved.riderId,
    lat: saved.lat,
    lng: saved.lng,
    updated_at: saved.updatedAt,
    online: true,
  };
}
