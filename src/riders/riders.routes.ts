import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../common/middleware/auth';
import { validateBody } from '../common/middleware/validate';
import { rateLimit } from '../common/middleware/rateLimit';
import { Errors } from '../common/errors/AppError';
import { env } from '../config/env';
import { handleRiderLocationPing } from './services/riderService';
import { acceptOffer, getPendingOffersForRider, rejectOffer } from '../dispatch/offers/offerService';

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const ridersRouter = Router();

ridersRouter.use(authenticate);

ridersRouter.post(
  '/:id/location',
  requireRole('RIDER', 'ADMIN'),
  rateLimit({ bucket: 'location', maxRequests: env.RATE_LIMIT_LOCATION_MAX }),
  validateBody(locationPingSchema),
  async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user?.role === 'RIDER' && req.user.riderId !== riderId) {
        throw Errors.forbidden('Riders can only update their own location');
      }
      const result = await handleRiderLocationPing(riderId, req.body.lat, req.body.lng);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * Exact required response contract:
 * { "offers": [ { "offer_id": "...", "order_id": "..." } ] }
 */
ridersRouter.get('/:id/offers', requireRole('RIDER', 'ADMIN'), async (req, res, next) => {
  try {
    const riderId = String(req.params.id);
    if (req.user?.role === 'RIDER' && req.user.riderId !== riderId) {
      throw Errors.forbidden('Riders can only view their own offers');
    }
    const offers = await getPendingOffersForRider(riderId);
    res.status(200).json({ offers });
  } catch (err) {
    next(err);
  }
});

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  requireRole('RIDER', 'ADMIN'),
  async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user?.role === 'RIDER' && req.user.riderId !== riderId) {
        throw Errors.forbidden('Riders can only accept their own offers');
      }
      const result = await acceptOffer(riderId, String(req.params.offerId));
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);

ridersRouter.post(
  '/:id/offers/:offerId/reject',
  requireRole('RIDER', 'ADMIN'),
  async (req, res, next) => {
    try {
      const riderId = String(req.params.id);
      if (req.user?.role === 'RIDER' && req.user.riderId !== riderId) {
        throw Errors.forbidden('Riders can only reject their own offers');
      }
      const result = await rejectOffer(riderId, String(req.params.offerId));
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);
