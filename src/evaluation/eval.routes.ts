import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { Router } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { withTransaction } from '../db/pool';
import { validateBody } from '../common/middleware/validate';
import { Errors } from '../common/errors/AppError';
import { signAuthToken } from '../auth/jwt';
import { getRedis, REDIS_KEYS } from '../config/redis';

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export const evalRouter = Router();

/**
 * Mandatory Evaluation Test Hook: POST /api/eval/actors
 * Disabled (404) unless EVAL_ACTORS_ENABLED=true.
 */
evalRouter.post('/actors', validateBody(actorsSchema), async (req, res, next) => {
  try {
    if (!env.EVAL_ACTORS_ENABLED) {
      throw Errors.notFound('Evaluation endpoint is disabled', 'EVAL_DISABLED');
    }

    const { riders, restaurants, customers, near, rider_capacity } = req.body as z.infer<typeof actorsSchema>;
    const batchTag = crypto.randomBytes(4).toString('hex');
    const defaultPasswordHash = await bcrypt.hash('eval_actor_password', 4);

    const created = await withTransaction(async (client) => {
      const riderOut: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
      const restaurantOut: Array<{ id: string; token: string }> = [];
      const customerOut: Array<{ id: string; token: string }> = [];

      // Create riders near the target coordinates
      for (let i = 0; i < riders; i++) {
        const email = `eval.rider.${batchTag}.${i}@tomato.local`;
        const uRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, role, name)
           VALUES ($1, $2, 'RIDER', $3) RETURNING id`,
          [email, defaultPasswordHash, `Eval Rider ${i + 1}`]
        );
        const userId = uRes.rows[0].id;
        const rRes = await client.query<{ id: string; capacity: number }>(
          `INSERT INTO riders (user_id, name, capacity)
           VALUES ($1, $2, $3) RETURNING id, capacity`,
          [userId, `Eval Rider ${i + 1}`, rider_capacity]
        );
        const riderId = rRes.rows[0].id;
        const jitterLat = near.lat + (Math.random() - 0.5) * 0.015;
        const jitterLng = near.lng + (Math.random() - 0.5) * 0.015;
        const token = signAuthToken({
          userId,
          role: 'RIDER',
          email,
          riderId,
        });
        riderOut.push({ id: riderId, token, capacity: rRes.rows[0].capacity, lat: jitterLat, lng: jitterLng });
      }

      // Create restaurants with a default menu item so orders can be placed immediately
      for (let i = 0; i < restaurants; i++) {
        const email = `eval.restaurant.${batchTag}.${i}@tomato.local`;
        const uRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, role, name)
           VALUES ($1, $2, 'RESTAURANT', $3) RETURNING id`,
          [email, defaultPasswordHash, `Eval Restaurant ${i + 1}`]
        );
        const userId = uRes.rows[0].id;
        const jitterLat = near.lat + (Math.random() - 0.5) * 0.01;
        const jitterLng = near.lng + (Math.random() - 0.5) * 0.01;
        const restRes = await client.query<{ id: string }>(
          `INSERT INTO restaurants (user_id, name, lat, lng, is_open)
           VALUES ($1, $2, $3, $4, TRUE) RETURNING id`,
          [userId, `Eval Restaurant ${i + 1}`, jitterLat, jitterLng]
        );
        const restaurantId = restRes.rows[0].id;

        // Seed default menu item (250.00)
        await client.query(
          `INSERT INTO menu_items (restaurant_id, name, price_cents, is_available)
           VALUES ($1, 'Eval Combo Meal', 25000, TRUE)`,
          [restaurantId]
        );

        const token = signAuthToken({
          userId,
          role: 'RESTAURANT',
          email,
          restaurantId,
        });
        restaurantOut.push({ id: restaurantId, token });
      }

      // Create customers
      for (let i = 0; i < customers; i++) {
        const email = `eval.customer.${batchTag}.${i}@tomato.local`;
        const uRes = await client.query<{ id: string }>(
          `INSERT INTO users (email, password_hash, role, name)
           VALUES ($1, $2, 'CUSTOMER', $3) RETURNING id`,
          [email, defaultPasswordHash, `Eval Customer ${i + 1}`]
        );
        const userId = uRes.rows[0].id;
        const cRes = await client.query<{ id: string }>(
          `INSERT INTO customers (user_id, default_lat, default_lng)
           VALUES ($1, $2, $3) RETURNING id`,
          [userId, near.lat, near.lng]
        );
        const customerId = cRes.rows[0].id;
        const token = signAuthToken({
          userId,
          role: 'CUSTOMER',
          email,
          customerId,
        });
        customerOut.push({ id: customerId, token });
      }

      return { riderOut, restaurantOut, customerOut };
    });

    // Seed fresh Redis GEO locations + heartbeats for all created riders
    if (created.riderOut.length > 0) {
      const redis = getRedis();
      const nowMs = Date.now();
      const pipeline = redis.pipeline();
      for (const r of created.riderOut) {
        pipeline.geoadd(REDIS_KEYS.ridersLocations, r.lng, r.lat, r.id);
        pipeline.zadd(REDIS_KEYS.ridersHeartbeats, nowMs, r.id);
      }
      await pipeline.exec();
    }

    res.status(201).json({
      riders: created.riderOut.map((r) => ({ id: r.id, token: r.token, capacity: r.capacity })),
      restaurants: created.restaurantOut,
      customers: created.customerOut,
    });
  } catch (err) {
    next(err);
  }
});
