const EARTH_RADIUS_KM = 6371;

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

/**
 * Computes straight-line great-circle distance in kilometers using Haversine formula.
 */
export function haversineDistanceKm(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export interface EtaInput {
  orderStatus: string;
  riderLat?: number | null;
  riderLng?: number | null;
  restaurantLat: number;
  restaurantLng: number;
  deliveryLat: number;
  deliveryLng: number;
  avgSpeedKmh?: number;
  roadFactor?: number;
}

export interface EtaResult {
  distanceKm: number;
  estimatedMinutes: number;
  stage: 'TO_RESTAURANT_THEN_CUSTOMER' | 'TO_CUSTOMER' | 'RESTAURANT_TO_CUSTOMER' | 'COMPLETED';
  methodology: string;
}

/**
 * Estimates delivery ETA using Haversine distance with an explicit road-distance adjustment factor.
 * This is an approximation and does NOT claim turn-by-turn road routing accuracy.
 */
export function calculateEta(input: EtaInput): EtaResult {
  const avgSpeedKmh = input.avgSpeedKmh ?? 25;
  const roadFactor = input.roadFactor ?? 1.35;

  if (input.orderStatus === 'DELIVERED' || input.orderStatus === 'CANCELLED') {
    return {
      distanceKm: 0,
      estimatedMinutes: 0,
      stage: 'COMPLETED',
      methodology: 'haversine_adjusted',
    };
  }

  const hasRider =
    typeof input.riderLat === 'number' &&
    typeof input.riderLng === 'number' &&
    Number.isFinite(input.riderLat) &&
    Number.isFinite(input.riderLng);

  let rawKm = 0;
  let stage: EtaResult['stage'];

  if (input.orderStatus === 'PICKED_UP' && hasRider) {
    rawKm = haversineDistanceKm(
      input.riderLat!,
      input.riderLng!,
      input.deliveryLat,
      input.deliveryLng
    );
    stage = 'TO_CUSTOMER';
  } else if (hasRider) {
    const leg1 = haversineDistanceKm(
      input.riderLat!,
      input.riderLng!,
      input.restaurantLat,
      input.restaurantLng
    );
    const leg2 = haversineDistanceKm(
      input.restaurantLat,
      input.restaurantLng,
      input.deliveryLat,
      input.deliveryLng
    );
    rawKm = leg1 + leg2;
    stage = 'TO_RESTAURANT_THEN_CUSTOMER';
  } else {
    rawKm = haversineDistanceKm(
      input.restaurantLat,
      input.restaurantLng,
      input.deliveryLat,
      input.deliveryLng
    );
    stage = 'RESTAURANT_TO_CUSTOMER';
  }

  const adjustedKm = rawKm * roadFactor;
  const travelMinutes = (adjustedKm / avgSpeedKmh) * 60;
  const estimatedMinutes = Math.max(1, Math.ceil(travelMinutes));

  return {
    distanceKm: Number(adjustedKm.toFixed(2)),
    estimatedMinutes,
    stage,
    methodology: 'haversine_adjusted',
  };
}
