import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { closePool, query } from '../../src/db/pool';
import { runMigrations } from '../../src/db/migrate';
import { resetEnvCache } from '../../src/config/env';
import { registerUser } from '../../src/auth/auth.service';
import { createOrder, transitionOrderStatus } from '../../src/orders/services/orderService';
import { processPaymentWebhook } from '../../src/payments/paymentWebhook.service';
import { dispatchOrder } from '../../src/dispatch/services/dispatchService';
import { acceptOffer, expirePendingOffers, rejectOffer } from '../../src/dispatch/offers/offerService';
import { signWebhookPayload } from '../../src/utils/crypto';
import crypto from 'crypto';

/**
 * Real PostgreSQL Concurrency & Correctness Invariant Tests.
 * Uses DATABASE_URL if USE_EXISTING_DB=true or TEST_DATABASE_URL is set,
 * otherwise boots postgres:16-alpine via Testcontainers.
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
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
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
  }, 90000);

  afterAll(async () => {
    await closePool();
    if (pgContainer) {
      await pgContainer.stop();
    }
  });

  async function assertGlobalDbInvariants() {
    // 1. No rider ever exceeds capacity across OFFERED + ACCEPTED reservations
    const capViolations = await query<{ rider_id: string; active: string; capacity: number }>(
      `SELECT r.id AS rider_id, COUNT(rcr.id)::text AS active, r.capacity
       FROM riders r
       LEFT JOIN rider_capacity_reservations rcr
         ON rcr.rider_id = r.id AND rcr.status IN ('OFFERED', 'ACCEPTED')
       GROUP BY r.id, r.capacity
       HAVING COUNT(rcr.id) > r.capacity`
    );
    expect(capViolations.rows).toEqual([]);

    // 2. No order ever has >1 PENDING offer
    const offerViolations = await query<{ order_id: string; c: string }>(
      `SELECT order_id, COUNT(*)::text AS c
       FROM rider_offers
       WHERE status = 'PENDING'
       GROUP BY order_id
       HAVING COUNT(*) > 1`
    );
    expect(offerViolations.rows).toEqual([]);

    // 3. No order ever has >1 ACTIVE assignment
    const assignViolations = await query<{ order_id: string; c: string }>(
      `SELECT order_id, COUNT(*)::text AS c
       FROM rider_assignments
       WHERE status = 'ACTIVE'
       GROUP BY order_id
       HAVING COUNT(*) > 1`
    );
    expect(assignViolations.rows).toEqual([]);
  }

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

  it('1. prevents duplicate orders when 10 concurrent requests share the same Idempotency-Key', async () => {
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
    await assertGlobalDbInvariants();
  });

  it('2. prevents duplicate payment side effects on concurrent webhook replays', async () => {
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
      Array.from({ length: 10 }, () => processPaymentWebhook(Buffer.from(raw, 'utf8'), sig))
    );

    const nonDuplicates = results.filter((r) => !r.duplicate);
    expect(nonDuplicates.length).toBe(1);

    const evtCount = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM payment_webhook_events WHERE event_id = $1`,
      [eventId]
    );
    expect(Number(evtCount.rows[0].c)).toBe(1);
  });

  it('3. prevents double pending offers when 10 dispatch workers race on the same order', async () => {
    const order = await makeReadyOrder('ten-workers');
    const rider = await registerUser({
      email: `conc.r10.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Race Rider 10',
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
      Array.from({ length: 10 }, () => dispatchOrder(order.id, { overrideCandidates: candidates }))
    );

    const created = outcomes.filter((o) => o.outcome === 'OFFER_CREATED');
    expect(created.length).toBe(1);

    const pendingCount = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM rider_offers WHERE order_id = $1 AND status = 'PENDING'`,
      [order.id]
    );
    expect(Number(pendingCount.rows[0].c)).toBe(1);
    await assertGlobalDbInvariants();
  });

  it('4. never exceeds rider capacity when 8 orders compete for a rider with capacity 2', async () => {
    const rider = await registerUser({
      email: `conc.cap.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Cap Rider',
      role: 'RIDER',
      capacity: 2,
    });
    const orders = await Promise.all(
      Array.from({ length: 8 }, (_, i) => makeReadyOrder(`cap-${i}`))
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
    expect(Number(activeRes.rows[0].c)).toBeGreaterThanOrEqual(1);
    await assertGlobalDbInvariants();
  });

  it('5. prevents two riders from accepting the same order (enforced by partial unique index & locks)', async () => {
    const order = await makeReadyOrder('two-riders');
    const riderA = await registerUser({
      email: `conc.ra.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Rider A',
      role: 'RIDER',
      capacity: 2,
    });
    const riderB = await registerUser({
      email: `conc.rb.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Rider B',
      role: 'RIDER',
      capacity: 2,
    });

    // Insert a pending offer for riderA via dispatch
    const dispA = await dispatchOrder(order.id, {
      overrideCandidates: [
        {
          riderId: riderA.user.riderId!,
          distanceMeters: 100,
          lat: 31.224,
          lng: 75.701,
          lastHeartbeatMs: Date.now(),
        },
      ],
    });
    expect(dispA.outcome).toBe('OFFER_CREATED');

    // Verify DB partial unique index prevents inserting a second PENDING offer for riderB on same order
    await expect(
      query(
        `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')`,
        [order.id, riderB.user.riderId]
      )
    ).rejects.toThrow();

    // Verify riderB cannot accept riderA's offer
    await expect(acceptOffer(riderB.user.riderId!, dispA.offerId!)).rejects.toMatchObject({
      statusCode: 403,
    });

    // riderA accepts validly
    const acceptedA = await acceptOffer(riderA.user.riderId!, dispA.offerId!);
    expect(acceptedA.status).toBe('ACCEPTED');

    // Even a synthetic second ACCEPTED offer cannot create a second ACTIVE assignment
    const synthOffer = await query<{ id: string }>(
      `INSERT INTO rider_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'ACCEPTED', NOW() + INTERVAL '30 seconds')
       RETURNING id`,
      [order.id, riderB.user.riderId]
    );
    await expect(
      query(
        `INSERT INTO rider_assignments (order_id, rider_id, offer_id, status)
         VALUES ($1, $2, $3, 'ACTIVE')`,
        [order.id, riderB.user.riderId, synthOffer.rows[0].id]
      )
    ).rejects.toThrow();

    await assertGlobalDbInvariants();
  });

  it('6. serializes offer acceptance against expiration — expired offer returns 409 and commits release once', async () => {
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
    await assertGlobalDbInvariants();
  });

  it('7. regression: lazy expiration on late acceptOffer COMMITS expiration & releases reservation before 409', async () => {
    const order = await makeReadyOrder('lazy-expire');
    const rider = await registerUser({
      email: `conc.lazy.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Lazy Exp Rider',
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

    // Expire in DB clock WITHOUT running expirePendingOffers
    await query(
      `UPDATE rider_offers SET expires_at = NOW() - INTERVAL '2 seconds' WHERE id = $1`,
      [dispatched.offerId]
    );

    await expect(acceptOffer(rider.user.riderId!, dispatched.offerId!)).rejects.toMatchObject({
      statusCode: 409,
      code: 'OFFER_EXPIRED',
    });

    // Verify expiration & reservation release actually COMMITTED (not rolled back!)
    const offerRow = await query<{ status: string }>(
      `SELECT status FROM rider_offers WHERE id = $1`,
      [dispatched.offerId]
    );
    expect(offerRow.rows[0].status).toBe('EXPIRED');

    const resRow = await query<{ status: string }>(
      `SELECT status FROM rider_capacity_reservations WHERE offer_id = $1`,
      [dispatched.offerId]
    );
    expect(resRow.rows[0].status).toBe('EXPIRED');

    // Verify retry outbox event was enqueued
    const retryEvt = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM outbox_events
       WHERE aggregate_id = $1 AND event_type = 'ORDER_DISPATCH_RETRY'`,
      [order.id]
    );
    expect(Number(retryEvt.rows[0].c)).toBeGreaterThanOrEqual(1);
    await assertGlobalDbInvariants();
  });

  it('8. regression: rejectOffer on expired offer marks EXPIRED and returns 409', async () => {
    const order = await makeReadyOrder('lazy-reject');
    const rider = await registerUser({
      email: `conc.lrej.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Lazy Rej Rider',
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
    await query(
      `UPDATE rider_offers SET expires_at = NOW() - INTERVAL '2 seconds' WHERE id = $1`,
      [dispatched.offerId]
    );

    await expect(rejectOffer(rider.user.riderId!, dispatched.offerId!)).rejects.toMatchObject({
      statusCode: 409,
      code: 'OFFER_EXPIRED',
    });

    const offerRow = await query<{ status: string }>(
      `SELECT status FROM rider_offers WHERE id = $1`,
      [dispatched.offerId]
    );
    expect(offerRow.rows[0].status).toBe('EXPIRED');
    await assertGlobalDbInvariants();
  });

  it('9. regression: DB trigger blocks reducing rider capacity below active reservations', async () => {
    const rider = await registerUser({
      email: `conc.capdown.${Date.now()}@test.local`,
      password: 'password123',
      name: 'CapDown Rider',
      role: 'RIDER',
      capacity: 2,
    });
    const order1 = await makeReadyOrder('capdown-1');
    const order2 = await makeReadyOrder('capdown-2');
    const candidates = [
      {
        riderId: rider.user.riderId!,
        distanceMeters: 80,
        lat: 31.224,
        lng: 75.701,
        lastHeartbeatMs: Date.now(),
      },
    ];
    await dispatchOrder(order1.id, { overrideCandidates: candidates });
    await dispatchOrder(order2.id, { overrideCandidates: candidates });

    // Rider now has 2 active OFFERED reservations -> reducing capacity to 1 MUST fail
    await expect(
      query(`UPDATE riders SET capacity = 1 WHERE id = $1`, [rider.user.riderId])
    ).rejects.toThrow(/capacity/i);

    await assertGlobalDbInvariants();
  });

  it('10. multiple expiration workers never double-expire or double-release across simulated restart', async () => {
    const order = await makeReadyOrder('restart-exp');
    const rider = await registerUser({
      email: `conc.rst.${Date.now()}@test.local`,
      password: 'password123',
      name: 'Restart Rider',
      role: 'RIDER',
      capacity: 1,
    });

    const dispatched = await dispatchOrder(order.id, {
      overrideCandidates: [
        {
          riderId: rider.user.riderId!,
          distanceMeters: 90,
          lat: 31.224,
          lng: 75.701,
          lastHeartbeatMs: Date.now(),
        },
      ],
    });
    expect(dispatched.outcome).toBe('OFFER_CREATED');

    // Simulate time passing while workers were restarted
    await query(
      `UPDATE rider_offers SET expires_at = NOW() - INTERVAL '31 seconds' WHERE id = $1`,
      [dispatched.offerId]
    );

    // 5 expiration workers wake up simultaneously after restart
    const counts = await Promise.all(Array.from({ length: 5 }, () => expirePendingOffers(50)));
    const totalExpired = counts.reduce((a, b) => a + b, 0);
    expect(totalExpired).toBe(1);

    const retryEvents = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM outbox_events
       WHERE aggregate_id = $1 AND event_type = 'ORDER_DISPATCH_RETRY'`,
      [order.id]
    );
    expect(Number(retryEvents.rows[0].c)).toBe(1);
    await assertGlobalDbInvariants();
  });
});
