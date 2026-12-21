import { runMigrations } from '../src/db/migrate';
import { registerUser } from '../src/auth/auth.service';
import { query, closePool } from '../src/db/pool';
import { getRedis, REDIS_KEYS, closeRedis } from '../src/config/redis';
import { logger } from '../src/config/logger';

async function seed() {
  await runMigrations();

  const existingAdmin = await query(`SELECT id FROM users WHERE email = 'admin@tomato.local'`);
  if (existingAdmin.rowCount === 0) {
    await registerUser({
      email: 'admin@tomato.local',
      password: 'admin_password_123',
      name: 'System Admin',
      role: 'ADMIN',
    });
  }

  let restaurantId: string;
  const existingRest = await query<{ id: string }>(
    `SELECT r.id FROM restaurants r JOIN users u ON u.id = r.user_id WHERE u.email = 'bistro@tomato.local'`
  );
  if (existingRest.rowCount && existingRest.rowCount > 0) {
    restaurantId = existingRest.rows[0].id;
  } else {
    const rest = await registerUser({
      email: 'bistro@tomato.local',
      password: 'restaurant_password_123',
      name: 'Tomato Bistro',
      restaurantName: 'Tomato Bistro',
      role: 'RESTAURANT',
      lat: 31.224,
      lng: 75.701,
    });
    restaurantId = rest.user.restaurantId!;
    await query(
      `INSERT INTO menu_items (restaurant_id, name, price_cents, is_available)
       VALUES ($1, 'Margherita Pizza', 25000, TRUE),
              ($1, 'Masala Fries', 12000, TRUE),
              ($1, 'Cold Coffee', 9000, TRUE)`,
      [restaurantId]
    );
  }

  const existingCust = await query(`SELECT id FROM users WHERE email = 'customer@tomato.local'`);
  if (existingCust.rowCount === 0) {
    await registerUser({
      email: 'customer@tomato.local',
      password: 'customer_password_123',
      name: 'Demo Customer',
      role: 'CUSTOMER',
      lat: 31.228,
      lng: 75.705,
    });
  }

  const redis = getRedis();
  for (let i = 1; i <= 5; i++) {
    const email = `rider${i}@tomato.local`;
    let riderId: string | undefined;
    const existing = await query<{ id: string }>(
      `SELECT rd.id FROM riders rd JOIN users u ON u.id = rd.user_id WHERE u.email = $1`,
      [email]
    );
    if (existing.rowCount && existing.rowCount > 0) {
      riderId = existing.rows[0].id;
    } else {
      const created = await registerUser({
        email,
        password: 'rider_password_123',
        name: `Rider ${i}`,
        role: 'RIDER',
        capacity: 2,
      });
      riderId = created.user.riderId;
    }
    if (riderId) {
      const lat = 31.224 + (i - 3) * 0.002;
      const lng = 75.701 + (i - 3) * 0.002;
      await redis.geoadd(REDIS_KEYS.ridersLocations, lng, lat, riderId);
      await redis.zadd(REDIS_KEYS.ridersHeartbeats, Date.now(), riderId);
    }
  }

  logger.info({ restaurantId }, 'Seed complete');
}

seed()
  .catch((err) => {
    logger.error({ err }, 'Seed failed');
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeRedis();
    await closePool();
  });
