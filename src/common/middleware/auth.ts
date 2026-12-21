import { NextFunction, Request, Response } from 'express';
import { Errors } from '../errors/AppError';
import { UserRole } from '../types';
import { verifyAuthToken } from '../../auth/jwt';

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  let token: string | undefined;

  if (header && header.startsWith('Bearer ')) {
    token = header.slice(7).trim();
  }

  if (!token) {
    next(Errors.unauthorized('Missing or invalid Authorization header'));
    return;
  }

  try {
    req.user = verifyAuthToken(token);
    next();
  } catch {
    next(Errors.unauthorized('Invalid or expired authentication token'));
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(Errors.unauthorized());
      return;
    }
    if (!roles.includes(req.user.role)) {
      next(Errors.forbidden(`Role ${req.user.role} is not permitted to perform this action`));
      return;
    }
    next();
  };
}
