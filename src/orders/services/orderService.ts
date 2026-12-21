import { PoolClient } from 'pg';
import { query, withTransaction } from '../../db/pool';
import { Errors } from '../../common/errors/AppError';
import { AuthUser, OrderStatus } from '../../common/types';
import { sha256Hex } from '../../utils/crypto';
import { validateOrderTransition } from '../state-machine/orderStateMachine';
import { mapOrderRow, OrderDto, OrderRow } from '../repositories/orderMapper';
import { getRedis, REDIS_KEYS } from '../../config/redis';
import { logger } from '../../config/logger';

export interface CreateOrderItemInput {
  menu_item_id: string;
  quantity: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: CreateOrderItemInput[];
  delivery_lat: number;
  delivery_lng: number;
  delivery_address?: string;
  notes?: string;
}

function canonicalOrderHash(input: CreateOrderInput): string {
  const sortedItems = [...input.items]
    .sort((a, b) => a.menu_item_id.localeCompare(b.menu_item_id))
    .map((i) => ({ menu_item_id: i.menu_item_id, quantity: i.quantity }));
  return sha256Hex(
    JSON.stringify({
      restaurant_id: input.restaurant_id,
      items: sortedItems,
      delivery_lat: input.delivery_lat,
      delivery_lng: input.delivery_lng,
      delivery_address: input.delivery_address ?? null,
    })
  );
}

async function fetchOrderByIdempotency(
  client: PoolClient,
  customerId: string,
  idempotencyKey: string
): Promise<OrderRow | null> {
  const existing = await client.query<OrderRow>(
    `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
    [customerId, idempotencyKey]
  );
  return existing.rows[0] ?? null;
}

export async function createOrder(
  user: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput
): Promise<{ order: OrderDto; replayed: boolean }> {
  if (!user.customerId) {
    throw Errors.forbidden('Only customer accounts can place orders');
  }
  const customerId = user.customerId;
  const requestHash = canonicalOrderHash(input);

  return withTransaction(async (client) => {
    // Fast-path check for existing idempotency key
    const existing = await fetchOrderByIdempotency(client, customerId, idempotencyKey);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw Errors.conflict(
          'Idempotency-Key was already used with a different request payload',
          'IDEMPOTENCY_KEY_CONFLICT'
        );
      }
      return { order: mapOrderRow(existing), replayed: true };
    }

    // Verify restaurant exists
    const restRes = await client.query<{ id: string; is_open: boolean }>(
      `SELECT id, is_open FROM restaurants WHERE id = $1`,
      [input.restaurant_id]
    );
    if (restRes.rowCount === 0) {
      throw Errors.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }
    if (!restRes.rows[0].is_open) {
      throw Errors.unprocessable('Restaurant is currently closed', 'RESTAURANT_CLOSED');
    }

    // Load and validate all menu items for this restaurant; compute total server-side in integer cents
    const itemIds = [...new Set(input.items.map((i) => i.menu_item_id))];
    const menuRes = await client.query<{
      id: string;
      name: string;
      price_cents: string;
      is_available: boolean;
    }>(
      `SELECT id, name, price_cents, is_available
       FROM menu_items
       WHERE restaurant_id = $1 AND id = ANY($2::uuid[])`,
      [input.restaurant_id, itemIds]
    );

    const menuMap = new Map(menuRes.rows.map((m) => [m.id, m]));
    let totalCents = 0n;
    const resolvedItems: Array<{
      menuItemId: string;
      name: string;
      unitPriceCents: bigint;
      quantity: number;
      lineTotalCents: bigint;
    }> = [];

    for (const item of input.items) {
      const menuItem = menuMap.get(item.menu_item_id);
      if (!menuItem) {
        throw Errors.unprocessable(
          `Menu item ${item.menu_item_id} does not belong to this restaurant`,
          'INVALID_MENU_ITEM'
        );
      }
      if (!menuItem.is_available) {
        throw Errors.unprocessable(
          `Menu item ${menuItem.name} is currently unavailable`,
          'MENU_ITEM_UNAVAILABLE'
        );
      }
      const unitPriceCents = BigInt(menuItem.price_cents);
      const lineTotalCents = unitPriceCents * BigInt(item.quantity);
      totalCents += lineTotalCents;
      resolvedItems.push({
        menuItemId: menuItem.id,
        name: menuItem.name,
        unitPriceCents,
        quantity: item.quantity,
        lineTotalCents,
      });
    }

    // Concurrency-safe insert using ON CONFLICT DO NOTHING on (customer_id, idempotency_key)
    const insertRes = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status, total_cents,
         delivery_lat, delivery_lng, delivery_address, idempotency_key, request_hash, notes
       )
       VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        customerId,
        input.restaurant_id,
        totalCents.toString(),
        input.delivery_lat,
        input.delivery_lng,
        input.delivery_address ?? null,
        idempotencyKey,
        requestHash,
        input.notes ?? null,
      ]
    );

    if (insertRes.rowCount === 0) {
      // Another concurrent transaction inserted the exact same (customer_id, idempotency_key)
      const winner = await fetchOrderByIdempotency(client, customerId, idempotencyKey);
      if (!winner) {
        throw Errors.conflict('Concurrent order creation conflict', 'IDEMPOTENCY_KEY_CONFLICT');
      }
      if (winner.request_hash !== requestHash) {
        throw Errors.conflict(
          'Idempotency-Key was already used with a different request payload',
          'IDEMPOTENCY_KEY_CONFLICT'
        );
      }
      return { order: mapOrderRow(winner), replayed: true };
    }

    const order = insertRes.rows[0];

    // Insert order items
    for (const ri of resolvedItems) {
      await client.query(
        `INSERT INTO order_items (order_id, menu_item_id, name_snapshot, unit_price_cents, quantity, line_total_cents)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          order.id,
          ri.menuItemId,
          ri.name,
          ri.unitPriceCents.toString(),
          ri.quantity,
          ri.lineTotalCents.toString(),
        ]
      );
    }

    // Create initial payment record
    await client.query(
      `INSERT INTO payments (order_id, amount_cents, status)
       VALUES ($1, $2, 'PENDING')`,
      [order.id, totalCents.toString()]
    );

    // Record initial status history
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by_user_id, changed_by_role, reason)
       VALUES ($1, NULL, 'PLACED', $2, $3, 'Order placed by customer')`,
      [order.id, user.userId, user.role]
    );

    return { order: mapOrderRow(order), replayed: false };
  });
}

export async function getOrderById(user: AuthUser, orderId: string): Promise<OrderDto> {
  const res = await query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (res.rowCount === 0) {
    throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
  }
  const order = res.rows[0];
  authorizeOrderRead(user, order);
  return mapOrderRow(order);
}

export function authorizeOrderRead(user: AuthUser, order: OrderRow): void {
  if (user.role === 'ADMIN') return;
  if (user.role === 'CUSTOMER' && user.customerId === order.customer_id) return;
  if (user.role === 'RESTAURANT' && user.restaurantId === order.restaurant_id) return;
  if (user.role === 'RIDER' && user.riderId && user.riderId === order.assigned_rider_id) return;
  throw Errors.forbidden('You do not have access to this order');
}

export async function listOrdersForUser(user: AuthUser): Promise<OrderDto[]> {
  if (user.role === 'ADMIN') {
    const res = await query<OrderRow>(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 100`);
    return res.rows.map(mapOrderRow);
  }
  if (user.role === 'CUSTOMER' && user.customerId) {
    const res = await query<OrderRow>(
      `SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [user.customerId]
    );
    return res.rows.map(mapOrderRow);
  }
  if (user.role === 'RESTAURANT' && user.restaurantId) {
    const res = await query<OrderRow>(
      `SELECT * FROM orders WHERE restaurant_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [user.restaurantId]
    );
    return res.rows.map(mapOrderRow);
  }
  if (user.role === 'RIDER' && user.riderId) {
    const res = await query<OrderRow>(
      `SELECT * FROM orders WHERE assigned_rider_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [user.riderId]
    );
    return res.rows.map(mapOrderRow);
  }
  return [];
}

async function publishOrderStatusEvent(order: OrderRow, fromStatus: OrderStatus): Promise<void> {
  try {
    const redis = getRedis();
    await redis.publish(
      REDIS_KEYS.orderTrackChannel(order.id),
      JSON.stringify({
        type: 'status',
        order_id: order.id,
        from_status: fromStatus,
        status: order.status,
        assigned_rider_id: order.assigned_rider_id,
        timestamp: new Date().toISOString(),
      })
    );
  } catch (err) {
    logger.warn({ err, orderId: order.id }, 'Failed to publish order status event to Redis');
  }
}

export async function transitionOrderStatus(
  user: AuthUser,
  orderId: string,
  targetStatus: OrderStatus,
  reason?: string
): Promise<OrderDto> {
  const { updatedOrder, fromStatus } = await withTransaction(async (client) => {
    // Row-level lock serializes concurrent transitions
    const res = await client.query<OrderRow>(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    if (res.rowCount === 0) {
      throw Errors.notFound('Order not found', 'ORDER_NOT_FOUND');
    }
    const order = res.rows[0];

    // Resource ownership check per role
    if (user.role === 'CUSTOMER' && order.customer_id !== user.customerId) {
      throw Errors.forbidden('Customers can only manage their own orders');
    }
    if (user.role === 'RESTAURANT' && order.restaurant_id !== user.restaurantId) {
      throw Errors.forbidden('Restaurants can only manage their own orders');
    }
    if (user.role === 'RIDER' && order.assigned_rider_id !== user.riderId) {
      throw Errors.forbidden('Only the assigned rider can update pickup/delivery status');
    }

    validateOrderTransition({
      from: order.status,
      to: targetStatus,
      role: user.role,
      paymentStatus: order.payment_status,
    });

    const timestampColumn =
      targetStatus === 'ACCEPTED'
        ? 'accepted_at'
        : targetStatus === 'READY'
          ? 'ready_at'
          : targetStatus === 'PICKED_UP'
            ? 'picked_up_at'
            : targetStatus === 'DELIVERED'
              ? 'delivered_at'
              : targetStatus === 'CANCELLED'
                ? 'cancelled_at'
                : null;

    const updateSql = timestampColumn
      ? `UPDATE orders SET status = $1, ${timestampColumn} = NOW(), updated_at = NOW() WHERE id = $2 AND status = $3 RETURNING *`
      : `UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2 AND status = $3 RETURNING *`;

    const updatedRes = await client.query<OrderRow>(updateSql, [targetStatus, order.id, order.status]);
    if (updatedRes.rowCount === 0) {
      throw Errors.conflict('Order status changed concurrently; please retry', 'ORDER_CONFLICT');
    }
    const updated = updatedRes.rows[0];

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by_user_id, changed_by_role, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [order.id, order.status, targetStatus, user.userId, user.role, reason ?? null]
    );

    // Transactional outbox: READY triggers asynchronous rider dispatch via RabbitMQ
    if (targetStatus === 'READY') {
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
         VALUES ('ORDER_READY_FOR_DISPATCH', 'ORDER', $1, $2::jsonb)`,
        [
          order.id,
          JSON.stringify({
            order_id: order.id,
            restaurant_id: order.restaurant_id,
            attempt: 1,
            enqueued_at: new Date().toISOString(),
          }),
        ]
      );
      await client.query(
        `INSERT INTO dispatch_attempts (order_id, attempt_count, status, first_dispatched_at)
         VALUES ($1, 0, 'PENDING', NOW())
         ON CONFLICT (order_id) DO NOTHING`,
        [order.id]
      );
    }

    // Release active rider assignment & capacity reservation when DELIVERED or CANCELLED
    if (targetStatus === 'DELIVERED') {
      await client.query(
        `UPDATE rider_assignments SET status = 'COMPLETED', completed_at = NOW()
         WHERE order_id = $1 AND status = 'ACTIVE'`,
        [order.id]
      );
      await client.query(
        `UPDATE rider_capacity_reservations SET status = 'RELEASED', updated_at = NOW()
         WHERE order_id = $1 AND status = 'ACCEPTED'`,
        [order.id]
      );
    }

    if (targetStatus === 'CANCELLED') {
      await client.query(
        `UPDATE rider_offers SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [order.id]
      );
      await client.query(
        `UPDATE rider_assignments SET status = 'CANCELLED', cancelled_at = NOW()
         WHERE order_id = $1 AND status = 'ACTIVE'`,
        [order.id]
      );
      await client.query(
        `UPDATE rider_capacity_reservations SET status = 'RELEASED', updated_at = NOW()
         WHERE order_id = $1 AND status IN ('OFFERED', 'ACCEPTED')`,
        [order.id]
      );
      await client.query(
        `UPDATE dispatch_attempts SET status = 'CANCELLED', updated_at = NOW()
         WHERE order_id = $1`,
        [order.id]
      );
    }

    return { updatedOrder: updated, fromStatus: order.status };
  });

  await publishOrderStatusEvent(updatedOrder, fromStatus);
  return mapOrderRow(updatedOrder);
}
