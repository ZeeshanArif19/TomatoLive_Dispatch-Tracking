import pino from 'pino';
import { env } from '../config/env';

export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'headers.authorization',
      'headers["x-signature"]',
      'password',
      'password_hash',
      'token',
      'secret',
      'PAYMENT_WEBHOOK_SECRET',
      'JWT_SECRET',
      'OPENAI_API_KEY',
    ],
    censor: '[REDACTED]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});
