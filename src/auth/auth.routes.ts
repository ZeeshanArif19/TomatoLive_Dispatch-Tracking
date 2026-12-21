import { Router } from 'express';
import { z } from 'zod';
import { validateBody } from '../common/middleware/validate';
import { authenticate } from '../common/middleware/auth';
import { rateLimit } from '../common/middleware/rateLimit';
import { env } from '../config/env';
import { loginUser, registerUser } from './auth.service';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']).default('CUSTOMER'),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  restaurantName: z.string().min(1).max(120).optional(),
  capacity: z.number().int().positive().max(20).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const authRouter = Router();

authRouter.post(
  '/register',
  rateLimit({ bucket: 'auth', maxRequests: env.RATE_LIMIT_AUTH_MAX }),
  validateBody(registerSchema),
  async (req, res, next) => {
    try {
      const result = await registerUser(req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  }
);

authRouter.post(
  '/login',
  rateLimit({ bucket: 'auth', maxRequests: env.RATE_LIMIT_AUTH_MAX }),
  validateBody(loginSchema),
  async (req, res, next) => {
    try {
      const result = await loginUser(req.body.email, req.body.password);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

authRouter.get('/me', authenticate, (req, res) => {
  res.status(200).json({ user: req.user });
});
