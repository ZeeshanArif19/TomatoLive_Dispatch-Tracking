import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { logger } from './config/logger';
import { env } from './config/env';
import { query } from './db/pool';
import { getRedis } from './config/redis';
import { errorHandler, notFoundHandler } from './common/middleware/errorHandler';
import { rateLimit } from './common/middleware/rateLimit';
import { authRouter } from './auth/auth.routes';
import { restaurantsRouter } from './restaurants/restaurants.routes';
import { ordersRouter } from './orders/orders.routes';
import { ridersRouter } from './riders/riders.routes';
import { paymentsRouter } from './payments/payments.routes';
import { trackingRouter } from './tracking/tracking.routes';
import { supportRouter } from './support/support.routes';
import { evalRouter } from './evaluation/eval.routes';
import { openApiSpec } from './docs/openapi';

export function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use(
    pinoHttp({
      logger,
      autoLogging: env.NODE_ENV !== 'test',
    })
  );

  // Service info root endpoint (for browser checks on base URL)
  app.get('/', (_req, res) => {
    res.status(200).json({
      service: 'tomato-live-api',
      status: 'ok',
      docs: '/docs',
      health: '/health',
      ready: '/ready',
    });
  });

  // Health & readiness probes
  app.get('/health', (_req, res) => {
    res.status(200).json({ status: 'ok', service: 'tomato-live-api' });
  });

  app.get('/ready', async (_req, res) => {
    try {
      await query('SELECT 1');
      await getRedis().ping();
      res.status(200).json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });

  // Swagger / OpenAPI docs
  app.get('/docs/openapi.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // IMPORTANT: Mount payment webhook BEFORE express.json() so exact raw bytes are preserved for HMAC-SHA256
  app.use('/api/payments', paymentsRouter);

  // JSON body parser for all other API routes
  app.use(express.json({ limit: '1mb' }));

  // Default rate limiter for normal API routes (skip eval hook so automated runners are not blocked)
  const defaultLimiter = rateLimit({ bucket: 'default', maxRequests: env.RATE_LIMIT_DEFAULT_MAX });
  app.use('/api', (req, res, next) => {
    if (req.path.startsWith('/eval')) {
      next();
      return;
    }
    void defaultLimiter(req, res, next);
  });

  app.use('/api/auth', authRouter);
  app.use('/api/restaurants', restaurantsRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/eval', evalRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
