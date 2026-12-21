import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { AuthUser } from '../common/types';

export function signAuthToken(user: AuthUser): string {
  return jwt.sign(
    {
      sub: user.userId,
      role: user.role,
      email: user.email,
      customerId: user.customerId,
      restaurantId: user.restaurantId,
      riderId: user.riderId,
    },
    env.JWT_SECRET,
    { expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'] }
  );
}

export function verifyAuthToken(token: string): AuthUser {
  const payload = jwt.verify(token, env.JWT_SECRET) as jwt.JwtPayload;
  return {
    userId: String(payload.sub),
    role: payload.role as AuthUser['role'],
    email: String(payload.email ?? ''),
    customerId: payload.customerId ? String(payload.customerId) : undefined,
    restaurantId: payload.restaurantId ? String(payload.restaurantId) : undefined,
    riderId: payload.riderId ? String(payload.riderId) : undefined,
  };
}
