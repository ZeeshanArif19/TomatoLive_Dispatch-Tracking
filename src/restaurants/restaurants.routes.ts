import { Router } from 'express';
import { z } from 'zod';
import { query } from '../db/pool';
import { authenticate, requireRole } from '../common/middleware/auth';
import { validateBody } from '../common/middleware/validate';
import { Errors } from '../common/errors/AppError';
import { amountToCents, centsToAmount } from '../utils/money';

export const restaurantsRouter = Router();

const createMenuItemSchema = z.object({
  name: z.string().min(1).max(120),
  price: z.number().positive(),
  is_available: z.boolean().default(true),
});

restaurantsRouter.get('/', async (_req, res, next) => {
  try {
    const result = await query(
      `SELECT id, name, lat, lng, is_open, created_at
       FROM restaurants
       ORDER BY created_at DESC`
    );
    res.json({ restaurants: result.rows });
  } catch (err) {
    next(err);
  }
});

restaurantsRouter.get('/:id/menu', async (req, res, next) => {
  try {
    const result = await query<{
      id: string;
      restaurant_id: string;
      name: string;
      price_cents: string;
      is_available: boolean;
    }>(
      `SELECT id, restaurant_id, name, price_cents, is_available
       FROM menu_items
       WHERE restaurant_id = $1
       ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json({
      items: result.rows.map((r) => ({
        id: r.id,
        restaurant_id: r.restaurant_id,
        name: r.name,
        price: centsToAmount(r.price_cents),
        is_available: r.is_available,
      })),
    });
  } catch (err) {
    next(err);
  }
});

restaurantsRouter.post(
  '/:id/menu',
  authenticate,
  requireRole('RESTAURANT', 'ADMIN'),
  validateBody(createMenuItemSchema),
  async (req, res, next) => {
    try {
      const restaurantId = String(req.params.id);
      if (req.user?.role === 'RESTAURANT' && req.user.restaurantId !== restaurantId) {
        throw Errors.forbidden('You can only manage menu items for your own restaurant');
      }

      const priceCents = amountToCents(req.body.price);
      const inserted = await query<{
        id: string;
        restaurant_id: string;
        name: string;
        price_cents: string;
        is_available: boolean;
      }>(
        `INSERT INTO menu_items (restaurant_id, name, price_cents, is_available)
         VALUES ($1, $2, $3, $4)
         RETURNING id, restaurant_id, name, price_cents, is_available`,
        [restaurantId, req.body.name, priceCents.toString(), req.body.is_available]
      );

      const row = inserted.rows[0];
      res.status(201).json({
        id: row.id,
        restaurant_id: row.restaurant_id,
        name: row.name,
        price: centsToAmount(row.price_cents),
        is_available: row.is_available,
      });
    } catch (err) {
      next(err);
    }
  }
);
