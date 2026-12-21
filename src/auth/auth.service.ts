import bcrypt from 'bcrypt';
import { withTransaction, query } from '../db/pool';
import { Errors } from '../common/errors/AppError';
import { AuthUser, UserRole } from '../common/types';
import { signAuthToken } from './jwt';

const BCRYPT_ROUNDS = 10;

export interface RegisterInput {
  email: string;
  password: string;
  name: string;
  role: UserRole;
  lat?: number;
  lng?: number;
  restaurantName?: string;
  capacity?: number;
}

export async function registerUser(input: RegisterInput): Promise<{ user: AuthUser; token: string }> {
  const email = input.email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  const authUser = await withTransaction(async (client) => {
    const existing = await client.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rowCount && existing.rowCount > 0) {
      throw Errors.conflict('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
    }

    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, role, name)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [email, passwordHash, input.role, input.name]
    );
    const userId = userRes.rows[0].id;

    let customerId: string | undefined;
    let restaurantId: string | undefined;
    let riderId: string | undefined;

    if (input.role === 'CUSTOMER') {
      const cRes = await client.query<{ id: string }>(
        `INSERT INTO customers (user_id, default_lat, default_lng)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [userId, input.lat ?? null, input.lng ?? null]
      );
      customerId = cRes.rows[0].id;
    } else if (input.role === 'RESTAURANT') {
      const rRes = await client.query<{ id: string }>(
        `INSERT INTO restaurants (user_id, name, lat, lng)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [userId, input.restaurantName ?? input.name, input.lat ?? 0, input.lng ?? 0]
      );
      restaurantId = rRes.rows[0].id;
    } else if (input.role === 'RIDER') {
      const rdRes = await client.query<{ id: string }>(
        `INSERT INTO riders (user_id, name, capacity)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [userId, input.name, input.capacity ?? 2]
      );
      riderId = rdRes.rows[0].id;
    }

    return {
      userId,
      role: input.role,
      email,
      customerId,
      restaurantId,
      riderId,
    };
  });

  const token = signAuthToken(authUser);
  return { user: authUser, token };
}

export async function loginUser(emailRaw: string, password: string): Promise<{ user: AuthUser; token: string }> {
  const email = emailRaw.trim().toLowerCase();
  const res = await query<{
    id: string;
    email: string;
    password_hash: string;
    role: UserRole;
    customer_id: string | null;
    restaurant_id: string | null;
    rider_id: string | null;
  }>(
    `SELECT u.id, u.email, u.password_hash, u.role,
            c.id AS customer_id,
            r.id AS restaurant_id,
            rd.id AS rider_id
     FROM users u
     LEFT JOIN customers c ON c.user_id = u.id
     LEFT JOIN restaurants r ON r.user_id = u.id
     LEFT JOIN riders rd ON rd.user_id = u.id
     WHERE u.email = $1`,
    [email]
  );

  if (res.rowCount === 0) {
    throw Errors.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const row = res.rows[0];
  const valid = await bcrypt.compare(password, row.password_hash);
  if (!valid) {
    throw Errors.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const authUser: AuthUser = {
    userId: row.id,
    role: row.role,
    email: row.email,
    customerId: row.customer_id ?? undefined,
    restaurantId: row.restaurant_id ?? undefined,
    riderId: row.rider_id ?? undefined,
  };

  return { user: authUser, token: signAuthToken(authUser) };
}
