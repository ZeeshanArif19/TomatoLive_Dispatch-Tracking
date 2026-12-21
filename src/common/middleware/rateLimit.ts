import { NextFunction, Request, Response } from 'express';
import { env } from '../../config/env';
import { getRedis, REDIS_KEYS } from '../../config/redis';
import { Errors } from '../errors/AppError';
import { logger } from '../../config/logger';

interface RateLimitOptions {
  bucket: string;
  maxRequests: number;
  windowSeconds?: number;
}

/**
 * Redis-backed fixed-window rate limiter.
 * Fails open gracefully if Redis is momentarily unreachable so core API availability is preserved.
 */
export function rateLimit(options: RateLimitOptions) {
  const windowSeconds = options.windowSeconds ?? env.RATE_LIMIT_WINDOW_SECONDS;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!env.RATE_LIMIT_ENABLED) {
      next();
      return;
    }

    const identity = req.user?.userId ?? req.ip ?? 'anonymous';
    const key = REDIS_KEYS.rateLimit(options.bucket, identity);

    try {
      const redis = getRedis();
      const count = await redis.incr(key);
      if (count === 1) {
        await redis.expire(key, windowSeconds);
      }

      const remaining = Math.max(0, options.maxRequests - count);
      res.setHeader('X-RateLimit-Limit', String(options.maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(remaining));

      if (count > options.maxRequests) {
        next(
          Errors.tooManyRequests('Rate limit exceeded. Please retry later.', {
            bucket: options.bucket,
            limit: options.maxRequests,
            windowSeconds,
          })
        );
        return;
      }
      next();
    } catch (err) {
      logger.warn({ err, bucket: options.bucket }, 'Rate limiter Redis error; failing open');
      next();
    }
  };
}
