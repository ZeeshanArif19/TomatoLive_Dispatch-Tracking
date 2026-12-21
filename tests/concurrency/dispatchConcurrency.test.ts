import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { closePool, query } from '../../src/db/pool';
import { runMigrations } from '../../src/db/migrate';
import { resetEnvCache } from '../../src/config/env';
import { registerUser } from '../../src/auth/auth.service';
import { createOrder, transitionOrderStatus } from '../../src/orders/services/orderService';
import { processPaymentWebhook } from '../../src/payments/paymentWebhook.service';
import { dispatchOrder } from '../../src/dispatch/services/dispatchService';
import { acceptOffer, expirePendingOffers } from '../../src/dispatch/offers/offerService';
import { signWebhookPayload } from '../../src/utils/crypto';
import crypto from 'crypto';

/**
 * Real PostgreSQL Concurrency Tests.
 * Uses DATABASE_URL if already provided (e.g. CI), otherwise boots postgres:16-alpine via Testcontainers.
 */
describe('PostgreSQL Concurrency & Correctness Invariants', () => {
  let pgContainer: StartedTestContainer | null = null;
  let customer: Awaited<ReturnType<typeof registerUser>>;
  let restaurant: Awaited<ReturnType<typeof registerUser>>;
  let menuItemId: string;

  beforeAll(async () => {
    if (!process.env.TEST_DATABASE_URL && process.env.USE_EXISTING_DB !== 'true') {
      pgContainer = await new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_USER: 'tomato',
          POSTGRES_PASSWORD: 'test_password',
          POSTGRES_DB: 'tomato_test',
        })
        .withExposedPorts(5432)
        .start();

      const host = pgContainer.getHost();
      const port = pgContainer.getMappedPort(5432);
      process.env.DATABASE_URL = `postgres://tomato:test_password@${host}:${port}/tomato_test`;
      resetEnvCache();
    } else if (process.env.TEST_DATABASE_URL) {
      process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
      resetEnvCache();
    }

    await runMigrations();

    customer = await registerUser({
      email: `conc.cust.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Conc Customer',
      role: 'CUSTOMER',
      lat: 31.225,
      lng: 75.702,
    });
    restaurant = await registerUser({
      email: `conc.rest.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Conc Bistro',
      restaurantName: 'Conc Bistro',
      role: 'RESTAURANT',
      lat: 31.224,
      lng: 75.701,
    });
    const mRes = await query<{ id: string }>(
      `INSERT INTO menu_items (restaurant_id, name, price_cents, is_available)
       VALUES ($1, 'Test Dish', 25000, TRUE) RETURNING id`,
      [restaurant.user.restaurantId]
    );
    menuItemId = mRes.rows[0].id;
  }, 60000);

  afterAll(async () => {
    await closePool();
    if (pgContainer) {
      await pgContainer.stop();
    }
  });

  async function makeReadyOrder(suffix: string) {
    const { order } = await createOrder(customer.user, `idem-${suffix}-${crypto.randomUUID()}`, {
      restaurant_id: restaurant.user.restaurantId!,
      items: [{ menu_item_id: menuItemId, quantity: 1 }],
      delivery_lat: 31.228,
      delivery_lng: 75.705,
    });
    const raw = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const sig = signWebhookPayload('whsec_aiopen_r2_test', Math.floor(Date.now() / 1000), raw);
    await processPaymentWebhook(Buffer.from(raw, 'utf8'), sig);
    await transitionOrderStatus(restaurant.user, order.id, 'ACCEPTED');
    await transitionOrderStatus(restaurant.user, order.id, 'READY');
    return order;
  }

  it('prevents duplicate orders when 10 concurrent requests share the same Idempotency-Key', async () => {
    const sharedKey = `race-key-${crypto.randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        createOrder(customer.user, sharedKey, {
          restaurant_id: restaurant.user.restaurantId!,
          items: [{ menu_item_id: menuItemId, quantity: 2 }],
          delivery_lat: 31.228,
          delivery_lng: 75.705,
        })
      )
    );

    const uniqueIds = new Set(results.map((r) => r.order.id));
    expect(uniqueIds.size).toBe(1);
    expect(results[0].order.total).toBe(500);
  });

  it('prevents duplicate payment side effects on concurrent webhook replays', async () => {
    const { order } = await createOrder(customer.user, `wh-race-${crypto.randomUUID()}`, {
      restaurant_id: restaurant.user.restaurantId!,
      items: [{ menu_item_id: menuItemId, quantity: 1 }],
      delivery_lat: 31.228,
      delivery_lng: 75.705,
    });
    const eventId = `evt_replay_${crypto.randomUUID()}`;
    const raw = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const sig = signWebhookPayload('whsec_aiopen_r2_test', Math.floor(Date.now() / 1000), raw);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => processPaymentWebhook(Buffer.from(raw, 'utf8'), sig))
    );

    const nonDuplicates = results.filter((r) => !r.duplicate);
    expect(nonDuplicates.length).toBe(1);

    const evtCount = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM payment_webhook_events WHERE event_id = $1`,
      [eventId]
    );
    expect(Number(evtCount.rows[0].c)).toBe(1);
  });

  it('prevents double pending offers when 8 dispatch workers race on the same order', async () => {
    const order = await makeReadyOrder('double-dispatch');
    const rider = await registerUser({
      email: `conc.r1.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Race Rider 1',
      role: 'RIDER',
      capacity: 2,
    });

    const candidates = [
      {
        riderId: rider.user.riderId!,
        distanceMeters: 150,
        lat: 31.224,
        lng: 75.701,
        lastHeartbeatMs: Date.now(),
      },
    ];

    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => dispatchOrder(order.id, { overrideCandidates: candidates }))
    );

    const created = outcomes.filter((o) => o.outcome === 'OFFER_CREATED');
    expect(created.length).toBe(1);

    const pendingCount = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM rider_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [order.id]
    );
    expect(Number(pendingCount.rows[0].c)).toBe(1);
  });

  it('never exceeds rider capacity when 6 orders compete for a rider with capacity 2', async () => {
    const rider = await registerUser({
      email: `conc.cap.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Cap Rider',
      role: 'RIDER',
      capacity: 2,
    });
    const orders = await Promise.all(
      Array.from({ length: 6 }, (_, i) => makeReadyOrder(`cap-${i}`))
    );
    const candidates = [
      {
        riderId: rider.user.riderId!,
        distanceMeters: 100,
        lat: 31.224,
        lng: 75.701,
        lastHeartbeatMs: Date.now(),
      },
    ];

    await Promise.all(orders.map((o) => dispatchOrder(o.id, { overrideCandidates: candidates })));

    const activeRes = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM rider_capacity_reservations
       WHERE rider_id = $1 AND status IN ('OFFERED', 'ACCEPTED')`,
      [rider.user.riderId]
    );
    expect(Number(activeRes.rows[0].c)).toBeLessThanOrEqual(2);
    expect(Number(activeRes.rows[0].c)).toBe(2);
  });

  it('serializes offer acceptance against expiration — expired offer returns 409 and releases slot once', async () => {
    const order = await makeReadyOrder('expire-race');
    const rider = await registerUser({
      email: `conc.exp.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Exp Rider',
      role: 'RIDER',
      capacity: 1,
    });

    const dispatched = await dispatchOrder(order.id, {
      overrideCandidates: [
        {
          riderId: rider.user.riderId!,
          distanceMeters: 120,
          lat: 31.224,
          lng: 75.701,
          lastHeartbeatMs: Date.now(),
        },
      ],
    });
    expect(dispatched.outcome).toBe('OFFER_CREATED');

    // Force offer expiration in PostgreSQL clock
    await query(
      `UPDATE rider_offers SET expires_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
      [dispatched.offerId]
    );

    const [acceptResult, expireCount] = await Promise.all([
      acceptOffer(rider.user.riderId!, dispatched.offerId!).catch((err) => ({ error: err })),
      expirePendingOffers(50),
    ]);

    expect('error' in acceptResult).toBe(true);
    expect((acceptResult as { error: { statusCode: number } }).error.statusCode).toBe(409);
    expect(expireCount).toBeGreaterThanOrEqual(0);

    const resRow = await query<{ status: string }>(
      `SELECT status FROM rider_capacity_reservations WHERE offer_id = $1`,
      [dispatched.offerId]
    );
    expect(resRow.rows[0].status).toBe('EXPIRED');
  });
});
