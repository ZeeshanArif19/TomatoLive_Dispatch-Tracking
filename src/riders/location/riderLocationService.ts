import { getRedis, REDIS_KEYS } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';

export interface RiderLocationPing {
  riderId: string;
  lat: number;
  lng: number;
  timestampMs?: number;
}

export interface NearbyRider {
  riderId: string;
  distanceMeters: number;
  lat: number;
  lng: number;
  lastHeartbeatMs: number;
}

/**
 * Records a rider's latest location in Redis GEO and updates their heartbeat timestamp.
 * High-frequency 5s pings stay in Redis rather than hammering PostgreSQL.
 */
export async function updateRiderLocation(ping: RiderLocationPing): Promise<{
  riderId: string;
  lat: number;
  lng: number;
  updatedAt: string;
}> {
  const redis = getRedis();
  const nowMs = ping.timestampMs ?? Date.now();

  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_KEYS.ridersLocations, ping.lng, ping.lat, ping.riderId);
  pipeline.zadd(REDIS_KEYS.ridersHeartbeats, nowMs, ping.riderId);
  await pipeline.exec();

  return {
    riderId: ping.riderId,
    lat: ping.lat,
    lng: ping.lng,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export async function getRiderLocation(riderId: string): Promise<{
  lat: number;
  lng: number;
  lastHeartbeatMs: number;
  isOnline: boolean;
} | null> {
  const redis = getRedis();
  const [posRes, scoreStr] = await Promise.all([
    redis.geopos(REDIS_KEYS.ridersLocations, riderId),
    redis.zscore(REDIS_KEYS.ridersHeartbeats, riderId),
  ]);

  const pos = posRes?.[0];
  if (!pos || pos[0] == null || pos[1] == null) {
    return null;
  }

  const lastHeartbeatMs = scoreStr ? Number(scoreStr) : 0;
  const offlineCutoff = Date.now() - env.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000;
  const isOnline = lastHeartbeatMs >= offlineCutoff;

  return {
    lng: Number(pos[0]),
    lat: Number(pos[1]),
    lastHeartbeatMs,
    isOnline,
  };
}

/**
 * Finds nearby ONLINE riders sorted by increasing distance.
 * Cross-checks Redis heartbeat freshness so stale GEO entries are never dispatched.
 */
export async function findNearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number = env.DISPATCH_SEARCH_RADIUS_KM,
  count: number = 50
): Promise<NearbyRider[]> {
  const redis = getRedis();
  const offlineCutoff = Date.now() - env.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000;

  // ioredis GEOSEARCH key FROMLONLAT lon lat BYRADIUS radius km ASC WITHDIST WITHCOORD COUNT count
  const raw = (await redis.call(
    'GEOSEARCH',
    REDIS_KEYS.ridersLocations,
    'FROMLONLAT',
    String(lng),
    String(lat),
    'BYRADIUS',
    String(radiusKm),
    'km',
    'ASC',
    'WITHDIST',
    'WITHCOORD',
    'COUNT',
    String(count)
  )) as Array<[string, string, [string, string]]>;

  if (!raw || raw.length === 0) {
    return [];
  }

  const riderIds = raw.map((entry) => entry[0]);
  const pipeline = redis.pipeline();
  for (const id of riderIds) {
    pipeline.zscore(REDIS_KEYS.ridersHeartbeats, id);
  }
  const scores = await pipeline.exec();

  const online: NearbyRider[] = [];
  for (let i = 0; i < raw.length; i++) {
    const [riderId, distKmStr, coords] = raw[i];
    const scoreResult = scores?.[i];
    const scoreVal = scoreResult && !scoreResult[0] ? Number(scoreResult[1]) : 0;

    // Exclude offline/stale riders
    if (!Number.isFinite(scoreVal) || scoreVal < offlineCutoff) {
      continue;
    }

    online.push({
      riderId,
      distanceMeters: Math.round(Number(distKmStr) * 1000),
      lng: Number(coords[0]),
      lat: Number(coords[1]),
      lastHeartbeatMs: scoreVal,
    });
  }

  return online;
}

/**
 * Removes riders whose heartbeat is older than RIDER_OFFLINE_THRESHOLD_SECONDS
 * from both the heartbeat sorted set and the GEO index.
 */
export async function cleanupStaleRiders(): Promise<number> {
  const redis = getRedis();
  const offlineCutoff = Date.now() - env.RIDER_OFFLINE_THRESHOLD_SECONDS * 1000;
  const staleIds = await redis.zrangebyscore(REDIS_KEYS.ridersHeartbeats, '-inf', `(${offlineCutoff}`);

  if (staleIds.length === 0) {
    return 0;
  }

  const pipeline = redis.pipeline();
  pipeline.zrem(REDIS_KEYS.ridersHeartbeats, ...staleIds);
  pipeline.zrem(REDIS_KEYS.ridersLocations, ...staleIds);
  await pipeline.exec();

  logger.debug({ removedCount: staleIds.length }, 'Cleaned up stale rider locations');
  return staleIds.length;
}
