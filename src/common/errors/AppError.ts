export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace(this, this.constructor);
  }
}

export const Errors = {
  badRequest: (message: string, code = 'BAD_REQUEST', details: Record<string, unknown> = {}) =>
    new AppError(400, code, message, details),
  unauthorized: (message = 'Authentication required', code = 'UNAUTHENTICATED', details: Record<string, unknown> = {}) =>
    new AppError(401, code, message, details),
  forbidden: (message = 'Access denied', code = 'FORBIDDEN', details: Record<string, unknown> = {}) =>
    new AppError(403, code, message, details),
  notFound: (message = 'Resource not found', code = 'NOT_FOUND', details: Record<string, unknown> = {}) =>
    new AppError(404, code, message, details),
  conflict: (message: string, code = 'CONFLICT', details: Record<string, unknown> = {}) =>
    new AppError(409, code, message, details),
  unprocessable: (message: string, code = 'VALIDATION_ERROR', details: Record<string, unknown> = {}) =>
    new AppError(422, code, message, details),
  tooManyRequests: (message = 'Too many requests', details: Record<string, unknown> = {}) =>
    new AppError(429, 'RATE_LIMITED', message, details),
  internal: (message = 'Internal server error') =>
    new AppError(500, 'INTERNAL_ERROR', message),
};
