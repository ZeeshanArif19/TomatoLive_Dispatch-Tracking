import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../common/middleware/auth';
import { validateBody } from '../common/middleware/validate';
import { Errors } from '../common/errors/AppError';
import {
  createOrder,
  getOrderById,
  listOrdersForUser,
  transitionOrderStatus,
} from './services/orderService';

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z.object({
        menu_item_id: z.string().uuid(),
        quantity: z.number().int().positive().max(100),
      })
    )
    .min(1),
  delivery_lat: z.number().min(-90).max(90),
  delivery_lng: z.number().min(-180).max(180),
  delivery_address: z.string().max(300).optional(),
  notes: z.string().max(500).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export const ordersRouter = Router();

ordersRouter.use(authenticate);

ordersRouter.post('/', requireRole('CUSTOMER'), validateBody(createOrderSchema), async (req, res, next) => {
  try {
    const idempotencyKey = req.header('Idempotency-Key')?.trim();
    if (!idempotencyKey) {
      throw Errors.badRequest('Idempotency-Key header is required', 'MISSING_IDEMPOTENCY_KEY');
    }

    const { order, replayed } = await createOrder(req.user!, idempotencyKey, req.body);
    res.setHeader('Idempotency-Replayed', replayed ? 'true' : 'false');
    res.status(replayed ? 200 : 201).json(order);
  } catch (err) {
    next(err);
  }
});

ordersRouter.get('/', async (req, res, next) => {
  try {
    const orders = await listOrdersForUser(req.user!);
    res.status(200).json({ orders });
  } catch (err) {
    next(err);
  }
});

ordersRouter.get('/:id', async (req, res, next) => {
  try {
    const order = await getOrderById(req.user!, String(req.params.id));
    res.status(200).json(order);
  } catch (err) {
    next(err);
  }
});

ordersRouter.post('/:id/status', validateBody(statusUpdateSchema), async (req, res, next) => {
  try {
    const order = await transitionOrderStatus(
      req.user!,
      String(req.params.id),
      req.body.status,
      req.body.reason
    );
    res.status(200).json(order);
  } catch (err) {
    next(err);
  }
});
