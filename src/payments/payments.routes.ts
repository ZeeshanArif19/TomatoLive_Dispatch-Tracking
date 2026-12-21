import express, { Router } from 'express';
import { processPaymentWebhook } from './paymentWebhook.service';

export const paymentsRouter = Router();

/**
 * Raw body MUST be captured exclusively on this route so HMAC-SHA256 is computed
 * over the exact bytes received on the wire (never re-serialized JSON).
 */
paymentsRouter.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  async (req, res, next) => {
    try {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}), 'utf8');

      const result = await processPaymentWebhook(rawBody, req.header('X-Signature'));
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);
