import { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../errors/AppError';
import { logger } from '../../config/logger';

interface PgError {
  code?: string;
  constraint?: string;
  message?: string;
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    res.status(400).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid request payload',
        details: {
          issues: err.issues.map((i) => ({
            path: i.path.join('.'),
            message: i.message,
          })),
        },
      },
    });
    return;
  }

  const pgErr = err as PgError;
  if (pgErr && typeof pgErr.code === 'string') {
    if (pgErr.code === '23505') {
      res.status(409).json({
        error: {
          code: 'DUPLICATE_CONFLICT',
          message: 'A conflicting resource already exists',
          details: pgErr.constraint ? { constraint: pgErr.constraint } : {},
        },
      });
      return;
    }
    if (pgErr.code === '22P02') {
      res.status(400).json({
        error: {
          code: 'INVALID_IDENTIFIER',
          message: 'Invalid input syntax',
          details: {},
        },
      });
      return;
    }
    if (pgErr.code === '23514' && pgErr.constraint === 'chk_legal_order_transition') {
      res.status(409).json({
        error: {
          code: 'INVALID_ORDER_TRANSITION',
          message: 'This order transition is not permitted',
          details: {},
        },
      });
      return;
    }
    if (pgErr.code === '23514' && pgErr.constraint === 'chk_rider_capacity_exceeded') {
      res.status(409).json({
        error: {
          code: 'RIDER_CAPACITY_EXCEEDED',
          message: 'Rider capacity limit reached',
          details: {},
        },
      });
      return;
    }
  }

  if (err instanceof SyntaxError && 'body' in err) {
    res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON body',
        details: {},
      },
    });
    return;
  }

  logger.error({ err, path: req.path, method: req.method }, 'Unhandled error');

  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
      details: {},
    },
  });
}

export function notFoundHandler(_req: Request, res: Response): void {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'Endpoint not found',
      details: {},
    },
  });
}
