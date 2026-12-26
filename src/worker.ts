import { env } from './config/env';
import { logger } from './config/logger';
import { closePool } from './db/pool';
import { closeRedis } from './config/redis';
import { closeRabbit } from './messaging/rabbitmq';
import { startDispatchConsumer, stopDispatchConsumer } from './dispatch/workers/dispatchWorker';
import { publishPendingOutboxEvents } from './outbox/outboxPublisher';
import { expirePendingOffers } from './dispatch/offers/offerService';
import { cleanupStaleRiders } from './riders/location/riderLocationService';

let stopping = false;
const timers: Array<ReturnType<typeof setInterval>> = [];

async function startWithRetry(fn: () => Promise<void>, label: string, maxAttempts = 15): Promise<void> {
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      await fn();
      return;
    } catch (err) {
      logger.warn({ err, attempt: i, label }, 'Retrying worker startup dependency');
      await new Promise((r) => setTimeout(r, Math.min(5000, i * 1000)));
    }
  }
  throw new Error(`Failed to start ${label} after ${maxAttempts} attempts`);
}

async function main() {
  logger.info('Starting Tomato Live worker process');

  await startWithRetry(startDispatchConsumer, 'RabbitMQ dispatch consumer');

  // 1. Outbox publisher loop
  const outboxTimer = setInterval(async () => {
    if (stopping) return;
    try {
      await publishPendingOutboxEvents(50);
    } catch (err) {
      logger.error({ err }, 'Outbox publisher tick failed');
    }
  }, env.OUTBOX_POLL_INTERVAL_MS);
  timers.push(outboxTimer);

  // 2. Database-backed offer expiration loop
  const expireTimer = setInterval(async () => {
    if (stopping) return;
    try {
      await expirePendingOffers(50);
    } catch (err) {
      logger.error({ err }, 'Offer expiration tick failed');
    }
  }, env.EXPIRATION_POLL_INTERVAL_MS);
  timers.push(expireTimer);

  // 3. Stale rider location cleanup loop
  const cleanupTimer = setInterval(async () => {
    if (stopping) return;
    try {
      await cleanupStaleRiders();
    } catch (err) {
      logger.error({ err }, 'Stale rider cleanup tick failed');
    }
  }, env.STALE_CLEANUP_INTERVAL_MS);
  timers.push(cleanupTimer);

  logger.info('Tomato Live worker is running (consumer + outbox + expiration + stale cleanup)');
}

async function shutdown(signal: string) {
  stopping = true;
  stopDispatchConsumer();
  logger.info({ signal }, 'Shutting down worker gracefully');
  for (const t of timers) clearInterval(t);
  await closeRabbit();
  await closeRedis();
  await closePool();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch(async (err) => {
  logger.fatal({ err }, 'Worker crashed on startup');
  await closeRabbit();
  await closeRedis();
  await closePool();
  process.exit(1);
});
