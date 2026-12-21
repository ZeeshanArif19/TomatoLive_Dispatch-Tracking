import { createApp } from './app';
import { env } from './config/env';
import { logger } from './config/logger';
import { closePool } from './db/pool';
import { closeRedis } from './config/redis';
import { closeRabbit } from './messaging/rabbitmq';

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV, evalEnabled: env.EVAL_ACTORS_ENABLED }, 'Tomato Live API server started');
});

async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down API server gracefully');
  server.close(async () => {
    await closeRabbit();
    await closeRedis();
    await closePool();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
