import { describe, it, expect } from 'vitest';
import { signWebhookPayload, verifyWebhookSignature } from '../../src/utils/crypto';
import { haversineDistanceKm, calculateEta } from '../../src/utils/geo';
import { amountToCents, centsToAmount } from '../../src/utils/money';
import { classifyOrderDelayFromData } from '../../src/support/delayClassifier';

describe('Payment Webhook HMAC Signature Verification', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = JSON.stringify({
    id: 'evt_123',
    type: 'payment.succeeded',
    data: { order_id: '00000000-0000-0000-0000-000000000001', amount: 250.0 },
  });

  it('accepts a valid signature within timestamp tolerance', () => {
    const now = 1700000000;
    const sig = signWebhookPayload(secret, now, rawBody);
    const result = verifyWebhookSignature(secret, Buffer.from(rawBody, 'utf8'), sig, 300, now + 10);
    expect(result.valid).toBe(true);
  });

  it('rejects a forged signature', () => {
    const now = 1700000000;
    const sig = signWebhookPayload('wrong_secret', now, rawBody);
    const result = verifyWebhookSignature(secret, Buffer.from(rawBody, 'utf8'), sig, 300, now);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  it('rejects a tampered raw body (whitespace change breaks HMAC)', () => {
    const now = 1700000000;
    const sig = signWebhookPayload(secret, now, rawBody);
    const tampered = rawBody + ' ';
    const result = verifyWebhookSignature(secret, Buffer.from(tampered, 'utf8'), sig, 300, now);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('INVALID_SIGNATURE');
  });

  it('rejects a stale timestamp', () => {
    const now = 1700000000;
    const sig = signWebhookPayload(secret, now - 400, rawBody);
    const result = verifyWebhookSignature(secret, Buffer.from(rawBody, 'utf8'), sig, 300, now);
    expect(result.valid).toBe(false);
    expect(result.reason).toBe('STALE_TIMESTAMP');
  });
});

describe('Haversine & ETA Calculations', () => {
  it('computes ~0 km for identical coordinates', () => {
    expect(haversineDistanceKm(31.224, 75.701, 31.224, 75.701)).toBeCloseTo(0, 5);
  });

  it('computes two-leg ETA before pickup and single-leg ETA after pickup', () => {
    const before = calculateEta({
      orderStatus: 'READY',
      riderLat: 31.220,
      riderLng: 75.700,
      restaurantLat: 31.224,
      restaurantLng: 75.701,
      deliveryLat: 31.230,
      deliveryLng: 75.710,
      avgSpeedKmh: 25,
      roadFactor: 1.35,
    });
    const after = calculateEta({
      orderStatus: 'PICKED_UP',
      riderLat: 31.224,
      riderLng: 75.701,
      restaurantLat: 31.224,
      restaurantLng: 75.701,
      deliveryLat: 31.230,
      deliveryLng: 75.710,
      avgSpeedKmh: 25,
      roadFactor: 1.35,
    });

    expect(before.stage).toBe('TO_RESTAURANT_THEN_CUSTOMER');
    expect(after.stage).toBe('TO_CUSTOMER');
    expect(before.distanceKm).toBeGreaterThan(after.distanceKm);
    expect(before.estimatedMinutes).toBeGreaterThanOrEqual(after.estimatedMinutes);
  });

  it('returns 0 minutes for delivered orders', () => {
    const res = calculateEta({
      orderStatus: 'DELIVERED',
      restaurantLat: 31.224,
      restaurantLng: 75.701,
      deliveryLat: 31.230,
      deliveryLng: 75.710,
    });
    expect(res.estimatedMinutes).toBe(0);
    expect(res.stage).toBe('COMPLETED');
  });
});

describe('Monetary minor-unit conversions', () => {
  it('avoids floating-point drift', () => {
    expect(amountToCents(19.99)).toBe(1999n);
    expect(amountToCents(250.0)).toBe(25000n);
    expect(centsToAmount(25000n)).toBe(250);
    expect(centsToAmount(amountToCents(0.1) + amountToCents(0.2))).toBe(0.3);
  });
});

describe('Delay Classifier', () => {
  it('returns explicit delay event classification with HIGH confidence', () => {
    const result = classifyOrderDelayFromData({
      orderId: 'order-1',
      status: 'READY',
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      delayEvents: [
        {
          id: 'evt-1',
          category: 'RIDER_UNAVAILABLE',
          description: 'No riders available in radius',
          source: 'dispatch_worker',
          created_at: new Date('2026-01-01T10:00:00Z'),
        },
      ],
    });
    expect(result.classification).toBe('RIDER_UNAVAILABLE');
    expect(result.confidence).toBe('HIGH');
    expect(result.supporting_events).toHaveLength(1);
  });

  it('detects restaurant preparation delay from timestamps', () => {
    const result = classifyOrderDelayFromData({
      orderId: 'order-2',
      status: 'READY',
      acceptedAt: new Date('2026-01-01T10:00:00Z'),
      readyAt: new Date('2026-01-01T10:40:00Z'),
      pickedUpAt: null,
      deliveredAt: null,
      delayEvents: [],
    });
    expect(result.classification).toBe('RESTAURANT_PREPARATION_DELAY');
    expect(result.confidence).toBe('MEDIUM');
  });

  it('returns UNKNOWN when no evidence exists (never fabricates causes)', () => {
    const result = classifyOrderDelayFromData({
      orderId: 'order-3',
      status: 'PLACED',
      acceptedAt: null,
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      delayEvents: [],
    });
    expect(result.classification).toBe('UNKNOWN');
    expect(result.confidence).toBe('LOW');
  });
});
