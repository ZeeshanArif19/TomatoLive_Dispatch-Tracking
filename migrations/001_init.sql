-- Tomato Live — Initial PostgreSQL Schema
-- All monetary amounts are stored as BIGINT integer minor units (cents/paise) to avoid floating-point errors.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users (Auth principal)
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN')),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Customers
CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  default_lat DOUBLE PRECISION,
  default_lng DOUBLE PRECISION,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Restaurants
CREATE TABLE IF NOT EXISTS restaurants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  is_open BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Riders
CREATE TABLE IF NOT EXISTS riders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Menu items
CREATE TABLE IF NOT EXISTS menu_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  price_cents BIGINT NOT NULL CHECK (price_cents >= 0),
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_menu_items_restaurant_id ON menu_items(restaurant_id);

-- 6. Orders
CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID NOT NULL REFERENCES customers(id),
  restaurant_id UUID NOT NULL REFERENCES restaurants(id),
  status TEXT NOT NULL DEFAULT 'PLACED'
    CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  total_cents BIGINT NOT NULL CHECK (total_cents >= 0),
  delivery_lat DOUBLE PRECISION NOT NULL CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng DOUBLE PRECISION NOT NULL CHECK (delivery_lng BETWEEN -180 AND 180),
  delivery_address TEXT,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  assigned_rider_id UUID REFERENCES riders(id),
  notes TEXT,
  accepted_at TIMESTAMPTZ,
  ready_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_orders_customer_idempotency UNIQUE (customer_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant_id ON orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_assigned_rider ON orders(assigned_rider_id) WHERE assigned_rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_customer_idempotency ON orders(customer_id, idempotency_key);

-- 7. Order items
CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id UUID NOT NULL REFERENCES menu_items(id),
  name_snapshot TEXT NOT NULL,
  unit_price_cents BIGINT NOT NULL CHECK (unit_price_cents >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total_cents BIGINT NOT NULL CHECK (line_total_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items(order_id);

-- 8. Payments
CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  amount_cents BIGINT NOT NULL CHECK (amount_cents >= 0),
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  provider_event_id TEXT,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 9. Payment webhook events (replay protection)
CREATE TABLE IF NOT EXISTS payment_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  order_id UUID REFERENCES orders(id),
  amount_cents BIGINT,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PROCESSED',
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_event_id ON payment_webhook_events(event_id);
CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_order_id ON payment_webhook_events(order_id);

-- 10. Rider offers
CREATE TABLE IF NOT EXISTS rider_offers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  distance_meters DOUBLE PRECISION,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ
);

-- CRITICAL INVARIANT: An order must not have more than one active pending offer.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rider_offers_one_pending_per_order
  ON rider_offers(order_id) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_rider_offers_rider_pending
  ON rider_offers(rider_id, status) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_rider_offers_pending_expires
  ON rider_offers(expires_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_rider_offers_order_rider
  ON rider_offers(order_id, rider_id);

-- 11. Rider assignments
CREATE TABLE IF NOT EXISTS rider_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  offer_id UUID NOT NULL UNIQUE REFERENCES rider_offers(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'COMPLETED', 'CANCELLED')),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ
);

-- CRITICAL INVARIANT: An order must not have more than one active accepted rider assignment.
CREATE UNIQUE INDEX IF NOT EXISTS uq_rider_assignments_one_active_per_order
  ON rider_assignments(order_id) WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_rider_assignments_rider_active
  ON rider_assignments(rider_id, status) WHERE status = 'ACTIVE';

-- 12. Rider capacity reservations
CREATE TABLE IF NOT EXISTS rider_capacity_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  offer_id UUID NOT NULL UNIQUE REFERENCES rider_offers(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'OFFERED'
    CHECK (status IN ('OFFERED', 'ACCEPTED', 'RELEASED', 'EXPIRED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rider_capacity_res_rider_active
  ON rider_capacity_reservations(rider_id, status)
  WHERE status IN ('OFFERED', 'ACCEPTED');
CREATE INDEX IF NOT EXISTS idx_rider_capacity_res_order
  ON rider_capacity_reservations(order_id);

-- CRITICAL DATABASE-LEVEL INVARIANT:
-- A rider must never have more active (OFFERED + ACCEPTED) capacity reservations than their capacity.
CREATE OR REPLACE FUNCTION enforce_rider_capacity()
RETURNS TRIGGER AS $$
DECLARE
  v_capacity INTEGER;
  v_active_count INTEGER;
BEGIN
  IF NEW.status IN ('OFFERED', 'ACCEPTED') THEN
    -- Lock the rider row to serialize concurrent reservations for this rider
    SELECT capacity INTO v_capacity
    FROM riders
    WHERE id = NEW.rider_id
    FOR UPDATE;

    IF v_capacity IS NULL THEN
      RAISE EXCEPTION 'Rider % does not exist', NEW.rider_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;

    SELECT COUNT(*) INTO v_active_count
    FROM rider_capacity_reservations
    WHERE rider_id = NEW.rider_id
      AND status IN ('OFFERED', 'ACCEPTED')
      AND id <> COALESCE(NEW.id, '00000000-0000-0000-0000-000000000000'::uuid);

    IF v_active_count >= v_capacity THEN
      RAISE EXCEPTION 'Rider % capacity exceeded (active: %, capacity: %)', NEW.rider_id, v_active_count, v_capacity
        USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_rider_capacity_exceeded';
    END IF;
  END IF;

  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_rider_capacity ON rider_capacity_reservations;
CREATE TRIGGER trg_enforce_rider_capacity
  BEFORE INSERT OR UPDATE OF status, rider_id
  ON rider_capacity_reservations
  FOR EACH ROW
  EXECUTE FUNCTION enforce_rider_capacity();

-- CRITICAL DATABASE-LEVEL INVARIANT:
-- Enforce legal order state transitions at the PostgreSQL level.
CREATE OR REPLACE FUNCTION enforce_order_status_transition()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status THEN
    IF NOT (
      (OLD.status = 'PLACED' AND NEW.status IN ('ACCEPTED', 'CANCELLED')) OR
      (OLD.status = 'ACCEPTED' AND NEW.status IN ('READY', 'CANCELLED')) OR
      (OLD.status = 'READY' AND NEW.status IN ('PICKED_UP', 'CANCELLED')) OR
      (OLD.status = 'PICKED_UP' AND NEW.status = 'DELIVERED')
    ) THEN
      RAISE EXCEPTION 'Illegal order status transition from % to %', OLD.status, NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_legal_order_transition';
    END IF;
  END IF;
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_order_status_transition ON orders;
CREATE TRIGGER trg_enforce_order_status_transition
  BEFORE UPDATE OF status
  ON orders
  FOR EACH ROW
  EXECUTE FUNCTION enforce_order_status_transition();

-- 13. Order status history
CREATE TABLE IF NOT EXISTS order_status_history (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  changed_by_user_id UUID REFERENCES users(id),
  changed_by_role TEXT,
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_status_history_order_id
  ON order_status_history(order_id, created_at);

-- 14. Transactional outbox events
CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id UUID NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending
  ON outbox_events(next_attempt_at, created_at)
  WHERE status = 'PENDING';

-- 15. Dispatch retry state per order (bounded backoff)
CREATE TABLE IF NOT EXISTS dispatch_attempts (
  order_id UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'OFFERED', 'ASSIGNED', 'EXHAUSTED', 'CANCELLED')),
  next_retry_at TIMESTAMPTZ,
  last_error TEXT,
  first_dispatched_at TIMESTAMPTZ,
  assigned_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 16. Delay events (operational evidence for AI support & delay classifier)
CREATE TABLE IF NOT EXISTS delay_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN (
    'RESTAURANT_PREPARATION_DELAY',
    'RIDER_UNAVAILABLE',
    'RIDER_ASSIGNMENT_DELAY',
    'DELIVERY_DELAY',
    'CUSTOMER_RELATED_DELAY',
    'UNKNOWN'
  )),
  description TEXT NOT NULL,
  source TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_delay_events_order_id ON delay_events(order_id, created_at);
CREATE INDEX IF NOT EXISTS idx_delay_events_category ON delay_events(category);

-- 17. Processed RabbitMQ messages (extra idempotency ledger)
CREATE TABLE IF NOT EXISTS processed_messages (
  message_id TEXT PRIMARY KEY,
  queue_name TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
