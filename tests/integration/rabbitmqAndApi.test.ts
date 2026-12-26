import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import request from 'supertest';
import crypto from 'crypto';
import { closePool, query } from '../../src/db/pool';
import { runMigrations } from '../../src/db/migrate';
import { closeRedis, getRedis, REDIS_KEYS } from '../../src/config/redis';
import { closeRabbit, publishToDispatchQueue } from '../../src/messaging/rabbitmq';
import { resetEnvCache } from '../../src/config/env';
import { createApp } from '../../src/app';
import { publishPendingOutboxEvents } from '../../src/outbox/outboxPublisher';
import { startDispatchConsumer, stopDispatchConsumer } from '../../src/dispatch/workers/dispatchWorker';
import { findNearbyOnlineRiders } from '../../src/riders/location/riderLocationService';
import { signWebhookPayload } from '../../src/utils/crypto';

/**
 * Full Integration Tests with real PostgreSQL, Redis, and RabbitMQ via Testcontainers.
 * Tests:
 * - RabbitMQ outage during outbox publication + recovery
 * - Duplicate RabbitMQ dispatch messages (processed_messages ledger + DB idempotency)
 * - Offline rider exclusion via Redis heartbeat expiry
 * - Mandatory API contract endpoints including POST /api/eval/actors & GET /api/riders/:id/offers
 */
describe('Full Integration: PostgreSQL + Redis + RabbitMQ + API Contracts', () => {
  let pgContainer: StartedTestContainer | null = null;
  let redisContainer: StartedTestContainer | null = null;
  let rmqContainer: StartedTestContainer | null = null;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    const useExisting = process.env.USE_EXISTING_DB === 'true';

    if (!useExisting) {
      const [pg, rd, rmq] = await Promise.all([
        new GenericContainer('postgres:16-alpine')
          .withEnvironment({
            POSTGRES_USER: 'tomato',
            POSTGRES_PASSWORD: 'test_password',
            POSTGRES_DB: 'tomato_int',
          })
          .withExposedPorts(5432)
          .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
          .start(),
        new GenericContainer('redis:7-alpine').withExposedPorts(6379).start(),
        new GenericContainer('rabbitmq:3.13-alpine')
          .withEnvironment({
            RABBITMQ_DEFAULT_USER: 'tomato',
            RABBITMQ_DEFAULT_PASS: 'test_password',
          })
          .withExposedPorts(5672)
          .withWaitStrategy(Wait.forLogMessage(/Server startup complete/))
          .start(),
      ]);
      pgContainer = pg;
      redisContainer = rd;
      rmqContainer = rmq;

      process.env.DATABASE_URL = `postgres://tomato:test_password@${pg.getHost()}:${pg.getMappedPort(5432)}/tomato_int`;
      process.env.REDIS_URL = `redis://${rd.getHost()}:${rd.getMappedPort(6379)}`;
      process.env.RABBITMQ_URL = `amqp://tomato:test_password@${rmq.getHost()}:${rmq.getMappedPort(5672)}`;
    }

    process.env.EVAL_ACTORS_ENABLED = 'true';
    process.env.RATE_LIMIT_ENABLED = 'false';
    process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
    process.env.JWT_SECRET = 'integration_test_jwt_secret_32_chars';
    resetEnvCache();

    await runMigrations();
    app = createApp();
  }, 120000);

  afterAll(async () => {
    stopDispatchConsumer();
    await closeRabbit();
    await closeRedis();
    await closePool();
    await Promise.all([
      pgContainer?.stop(),
      redisContainer?.stop(),
      rmqContainer?.stop(),
    ]);
  });

  it('excludes riders who go offline (stale Redis heartbeat) from dispatch discovery', async () => {
    const onlineId = crypto.randomUUID();
    const offlineId = crypto.randomUUID();
    const redis = getRedis();
    const now = Date.now();
    const stale = now - 120 * 1000; // 2 minutes ago (> 60s threshold)

    await redis.geoadd(REDIS_KEYS.ridersLocations, 75.701, 31.224, onlineId);
    await redis.zadd(REDIS_KEYS.ridersHeartbeats, now, onlineId);

    await redis.geoadd(REDIS_KEYS.ridersLocations, 75.701, 31.224, offlineId);
    await redis.zadd(REDIS_KEYS.ridersHeartbeats, stale, offlineId);

    const nearby = await findNearbyOnlineRiders(31.224, 75.701, 5, 20);
    const ids = nearby.map((n) => n.riderId);
    expect(ids).toContain(onlineId);
    expect(ids).not.toContain(offlineId);
  });

  it('keeps outbox events PENDING during RabbitMQ outage and publishes cleanly once recovered', async () => {
    const realRmqUrl = process.env.RABBITMQ_URL!;

    // Insert an outbox event
    const fakeOrderId = crypto.randomUUID();
    const evtRes = await query<{ id: string }>(
      `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
       VALUES ('ORDER_READY_FOR_DISPATCH', 'ORDER', $1, $2::jsonb)
       RETURNING id`,
      [fakeOrderId, JSON.stringify({ order_id: fakeOrderId, attempt: 1 })]
    );
    const outboxId = evtRes.rows[0].id;

    // Simulate RabbitMQ outage by pointing to an unreachable port
    await closeRabbit();
    process.env.RABBITMQ_URL = 'amqp://tomato:test_password@127.0.0.1:1';
    resetEnvCache();

    const publishedDuringOutage = await publishPendingOutboxEvents(50);
    expect(publishedDuringOutage).toBe(0);

    const afterOutage = await query<{ status: string; attempts: number; last_error: string | null }>(
      `SELECT status, attempts, last_error FROM outbox_events WHERE id = $1`,
      [outboxId]
    );
    expect(afterOutage.rows[0].status).toBe('PENDING');
    expect(afterOutage.rows[0].attempts).toBe(1);
    expect(afterOutage.rows[0].last_error).toBeTruthy();

    // Restore RabbitMQ URL and reset next_attempt_at to simulate backoff elapsing
    process.env.RABBITMQ_URL = realRmqUrl;
    resetEnvCache();
    await query(
      `UPDATE outbox_events SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1`,
      [outboxId]
    );

    const publishedAfterRecovery = await publishPendingOutboxEvents(50);
    expect(publishedAfterRecovery).toBeGreaterThanOrEqual(1);

    const afterRecovery = await query<{ status: string; published_at: Date | null }>(
      `SELECT status, published_at FROM outbox_events WHERE id = $1`,
      [outboxId]
    );
    expect(afterRecovery.rows[0].status).toBe('PUBLISHED');
    expect(afterRecovery.rows[0].published_at).toBeTruthy();
  });

  it('end-to-end flow: eval actors -> order -> webhook -> READY -> RabbitMQ duplicate delivery -> rider accept', async () => {
    // 1. POST /api/eval/actors
    const actorsRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 31.224, lng: 75.701 },
        rider_capacity: 2,
      });
    expect(actorsRes.status).toBe(201);
    const rider = actorsRes.body.riders[0];
    const restaurant = actorsRes.body.restaurants[0];
    const customer = actorsRes.body.customers[0];

    // Update rider location directly near restaurant
    const locRes = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ lat: 31.224, lng: 75.701 });
    expect(locRes.status).toBe(200);

    // Get menu item
    const menuRes = await request(app).get(`/api/restaurants/${restaurant.id}/menu`);
    expect(menuRes.status).toBe(200);
    const menuItem = menuRes.body.items[0];

    // 2. POST /api/orders
    const createRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', `int-e2e-${crypto.randomUUID()}`)
      .send({
        restaurant_id: restaurant.id,
        items: [{ menu_item_id: menuItem.id, quantity: 1 }],
        delivery_lat: 31.229,
        delivery_lng: 75.706,
      });
    expect(createRes.status).toBe(201);
    const order = createRes.body;

    // 3. Accepting unpaid order MUST fail with 409
    const unpaidAccept = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(unpaidAccept.status).toBe(409);

    // 4. Signed payment webhook
    const rawBody = JSON.stringify({
      id: `evt_int_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const sig = signWebhookPayload('whsec_aiopen_r2_test', Math.floor(Date.now() / 1000), rawBody);
    const whRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', sig)
      .send(rawBody);
    expect(whRes.status).toBe(200);
    expect(whRes.body.payment_status).toBe('SUCCEEDED');

    // Payment success does NOT auto-accept the order
    const getAfterPay = await request(app)
      .get(`/api/orders/${order.id}`)
      .set('Authorization', `Bearer ${customer.token}`);
    expect(getAfterPay.status).toBe(200);
    expect(getAfterPay.body.status).toBe('PLACED');
    expect(getAfterPay.body.payment_status).toBe('SUCCEEDED');

    // 5. Restaurant accepts and marks READY
    const accRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'ACCEPTED' });
    expect(accRes.status).toBe(200);

    const readyRes = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set('Authorization', `Bearer ${restaurant.token}`)
      .send({ status: 'READY' });
    expect(readyRes.status).toBe(200);

    // 6. Start consumer, publish outbox AND publish a duplicate message with same messageId
    await startDispatchConsumer();
    await publishPendingOutboxEvents(50);

    const dupMsgId = `dup-msg-${crypto.randomUUID()}`;
    await publishToDispatchQueue(dupMsgId, { order_id: order.id });
    await publishToDispatchQueue(dupMsgId, { order_id: order.id });

    // Poll GET /api/riders/:id/offers for exact contract shape
    let offers: Array<{ offer_id: string; order_id: string }> = [];
    for (let i = 0; i < 20; i++) {
      const offersRes = await request(app)
        .get(`/api/riders/${rider.id}/offers`)
        .set('Authorization', `Bearer ${rider.token}`);
      expect(offersRes.status).toBe(200);
      expect(Object.keys(offersRes.body)).toEqual(['offers']);
      offers = offersRes.body.offers;
      if (offers.length > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }

    expect(offers.length).toBe(1);
    expect(offers[0].order_id).toBe(order.id);
    expect(Object.keys(offers[0]).sort()).toEqual(['offer_id', 'order_id']);

    // Verify processed_messages ledger recorded the duplicate messageId once
    const pm = await query<{ c: string }>(
      `SELECT COUNT(*)::text AS c FROM processed_messages WHERE message_id = $1`,
      [dupMsgId]
    );
    expect(Number(pm.rows[0].c)).toBe(1);

    // 7. Rider accepts offer
    const acceptOfferRes = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offers[0].offer_id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acceptOfferRes.status).toBe(200);
    expect(acceptOfferRes.body.status).toBe('ACCEPTED');

    // 8. AI Support deterministic fallback & customer authorization
    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customer.token}`)
      .send({ order_id: order.id, question: 'Where is my order?' });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.mode).toBe('deterministic_fallback');
    expect(supportRes.body.answer).toContain('READY');
  });
});
