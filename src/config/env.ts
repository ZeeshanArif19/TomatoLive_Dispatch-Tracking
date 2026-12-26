import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.string().min(1).default('postgres://tomato:tomato_dev_password@localhost:5432/tomato_live'),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  RABBITMQ_URL: z.string().min(1).default('amqp://tomato:tomato_dev_password@localhost:5672'),

  JWT_SECRET: z.string().min(8).default('dev_jwt_secret_change_in_production_32chars'),
  JWT_EXPIRES_IN: z.string().default('24h'),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  EVAL_ACTORS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  DISPATCH_SEARCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_RETRIES: z.coerce.number().int().positive().default(5),
  DISPATCH_RETRY_BASE_MS: z.coerce.number().int().positive().default(2000),
  OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().positive().default(60),
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(500),
  EXPIRATION_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  STALE_CLEANUP_INTERVAL_MS: z.coerce.number().int().positive().default(15000),
  AVG_RIDER_SPEED_KMH: z.coerce.number().positive().default(25),
  ROAD_DISTANCE_FACTOR: z.coerce.number().positive().default(1.35),

  RATE_LIMIT_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),
  RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_LOCATION_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_DEFAULT_MAX: z.coerce.number().int().positive().default(200),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),

  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
});

export type EnvConfig = z.infer<typeof envSchema>;

let cachedEnv: EnvConfig | null = null;

export function getEnv(): EnvConfig {
  if (!cachedEnv) {
    cachedEnv = envSchema.parse(process.env);
  }
  return cachedEnv;
}

export const env: EnvConfig = getEnv();

export function resetEnvCache(): void {
  cachedEnv = envSchema.parse(process.env);
  Object.assign(env, cachedEnv);
}
