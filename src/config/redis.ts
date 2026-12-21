import Redis from 'ioredis';
import { env } from '../config/env';
import { logger } from '../config/logger';

let redisClient: Redis | null = null;
let redisSubClient: Redis | null = null;

export const REDIS_KEYS = {
  ridersLocations: 'riders:locations',
  ridersHeartbeats: 'riders:heartbeats',
  riderMeta: (riderId: string) => `riders:meta:${riderId}`,
  orderTrackChannel: (orderId: string) => `orders:track:${orderId}`,
  rateLimit: (bucket: string, key: string) => `ratelimit:${bucket}:${key}`,
};

export function getRedis(): Redis {
  if (!redisClient) {
    redisClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    redisClient.on('error', (err) => {
      logger.error({ err }, 'Redis client error');
    });
  }
  return redisClient;
}

export function createRedisSubscriber(): Redis {
  if (!redisSubClient) {
    redisSubClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      lazyConnect: false,
    });
    redisSubClient.on('error', (err) => {
      logger.error({ err }, 'Redis subscriber error');
    });
  }
  return redisSubClient;
}

export async function closeRedis(): Promise<void> {
  if (redisSubClient) {
    await redisSubClient.quit().catch(() => {});
    redisSubClient = null;
  }
  if (redisClient) {
    await redisClient.quit().catch(() => {});
    redisClient = null;
  }
}
