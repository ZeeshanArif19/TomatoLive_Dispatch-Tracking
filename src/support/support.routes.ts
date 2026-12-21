import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../common/middleware/auth';
import { validateBody } from '../common/middleware/validate';
import { askSupport } from './supportService';
import { classifyOrderDelay, getAggregatedDelayStats } from './delayClassifier';
import { Errors } from '../common/errors/AppError';

const askSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(1000),
});

export const supportRouter = Router();

supportRouter.use(authenticate);

supportRouter.post('/ask', validateBody(askSchema), async (req, res, next) => {
  try {
    const answer = await askSupport(req.user!, req.body.order_id, req.body.question);
    res.status(200).json(answer);
  } catch (err) {
    next(err);
  }
});

supportRouter.get('/delays/summary', requireRole('ADMIN'), async (_req, res, next) => {
  try {
    const stats = await getAggregatedDelayStats();
    res.status(200).json({ summary: stats });
  } catch (err) {
    next(err);
  }
});

supportRouter.get('/delays/:orderId', requireRole('ADMIN', 'RESTAURANT'), async (req, res, next) => {
  try {
    const result = await classifyOrderDelay(String(req.params.orderId));
    if (!result) {
      throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});
