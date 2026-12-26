# Tomato Live — Architecture & Engineering Design

This document describes the system architecture, data model, concurrency guarantees, and key engineering trade-offs for **Tomato Live**.

---

## 1. System Architecture Diagram

```mermaid
flowchart LR
  Client["Clients / Evaluation Runner"] --> API["Express API (src/server.ts)"]
  API --> PG[("PostgreSQL 16\n(Source of Truth)")]
  API --> Redis[("Redis 7\n(GEO + Heartbeats + Pub/Sub + Rate Limit)")]
  API -. "SSE: GET /api/orders/:id/track" .-> Client

  Worker["Worker Process (src/worker.ts)"] --> Outbox["Outbox Publisher\n(FOR UPDATE SKIP LOCKED)"]
  Outbox --> PG
  Outbox -- "ConfirmChannel\n(persistent + broker confirms)" --> RMQ["RabbitMQ 3.13\n(dispatch.orders + DLX/DLQ)"]
  RMQ --> Dispatch["Dispatch Consumer\n(auto-reconnect + processed_messages)"]
  Dispatch --> Redis
  Dispatch --> PG
  Worker --> Expire["Offer Expiration Loop\n(DB Clock + SKIP LOCKED)"]
  Expire --> PG
  Worker --> Cleanup["Stale Rider Cleanup Loop\n(60s heartbeat threshold)"]
  Cleanup --> Redis
```

### Runtime Processes
1. **API Server (`src/server.ts`)**: Stateless Express 4 HTTP server handling auth, orders, menus, rider location pings, offer queries/accept/reject, raw-body payment webhooks, SSE live tracking, grounded AI support, and the gated eval hook.
2. **Worker Process (`src/worker.ts`)**: Background process running four coordinated loops:
   - **Transactional Outbox Publisher**: Polls `outbox_events` (`FOR UPDATE SKIP LOCKED`) and publishes persistent messages to RabbitMQ using publisher confirms (`ConfirmChannel`).
   - **RabbitMQ Dispatch Consumer**: Consumes `dispatch.orders` with manual `ack`/`nack`, DLQ routing for poison messages, `processed_messages` duplicate guard, and automatic reconnect on channel close.
   - **Offer Expiration Loop**: Sweeps expired `PENDING` offers using PostgreSQL's authoritative `NOW()` clock and `FOR UPDATE SKIP LOCKED`.
   - **Stale Rider Cleanup Loop**: Removes riders whose heartbeat is older than `RIDER_OFFLINE_THRESHOLD_SECONDS` (60s) from Redis GEO and heartbeat sorted sets.

---

## 2. Data Model (PostgreSQL 16 + Redis 7)

### PostgreSQL Schema (`migrations/001_init.sql`, `migrations/002_rider_capacity_update_trigger.sql`)

```mermaid
erDiagram
  users ||--o| customers : "role=CUSTOMER"
  users ||--o| restaurants : "role=RESTAURANT"
  users ||--o| riders : "role=RIDER"
  restaurants ||--o{ menu_items : "offers"
  customers ||--o{ orders : "places"
  restaurants ||--o{ orders : "fulfills"
  riders ||--o{ orders : "assigned_rider_id"
  orders ||--o{ order_items : "contains"
  menu_items ||--o{ order_items : "referenced_by"
  orders ||--|| payments : "has"
  orders ||--o{ payment_webhook_events : "audit"
  orders ||--o{ order_status_history : "timeline"
  orders ||--o{ rider_offers : "dispatched_via"
  riders ||--o{ rider_offers : "receives"
  rider_offers ||--|| rider_assignments : "accepted_into"
  rider_offers ||--|| rider_capacity_reservations : "reserves"
  orders ||--|| dispatch_attempts : "tracks_retries"
  orders ||--o{ delay_events : "records_delays"
```

#### Core Tables
| Table | Responsibility | Key Constraints / Indexes |
|---|---|---|
| `users` | Auth principal & role | `UNIQUE (email)`, `CHECK (role IN ('CUSTOMER','RESTAURANT','RIDER','ADMIN'))` |
| `customers`, `restaurants`, `riders` | Role profiles & `riders.capacity` | `UNIQUE (user_id)`, `CHECK (capacity > 0)` |
| `menu_items` | Authoritative server-side prices | `price_cents BIGINT CHECK (>= 0)` |
| `orders` | Core order state & payment status | `UNIQUE (customer_id, idempotency_key)`, trigger `enforce_order_status_transition` |
| `order_items` | Immutable price/name snapshots | `unit_price_cents BIGINT`, `line_total_cents BIGINT` |
| `payments` | Current payment state per order | `UNIQUE (order_id)`, `amount_cents BIGINT` |
| `payment_webhook_events` | Webhook replay protection ledger | `UNIQUE (event_id)` |
| `rider_offers` | Time-bounded dispatch offers (30s TTL) | Partial unique index `uq_rider_offers_one_pending_per_order` (`WHERE status = 'PENDING'`) |
| `rider_assignments` | Authoritative active assignments | Partial unique index `uq_rider_assignments_one_active_per_order` (`WHERE status = 'ACTIVE'`) |
| `rider_capacity_reservations` | Pending (`OFFERED`) + accepted (`ACCEPTED`) slots | Trigger `enforce_rider_capacity` (INSERT/UPDATE) + trigger `enforce_rider_capacity_on_rider_update` on `riders` |
| `order_status_history` | Append-only status audit trail | Indexed by `(order_id, created_at)` |
| `outbox_events` | Transactional outbox for RabbitMQ | Partial index on `status = 'PENDING'` |
| `dispatch_attempts` | Bounded backoff retry tracker | `PRIMARY KEY (order_id)` |
| `delay_events` | Operational delay evidence for AI support | Indexed by `(order_id, created_at)` and `category` |
| `processed_messages` | Consumer duplicate-delivery ledger | `PRIMARY KEY (message_id)` |

### Redis Keys
| Key Pattern | Data Structure | Purpose |
|---|---|---|
| `riders:locations` | Geospatial (`GEOADD` / `GEOSEARCH`) | Live rider coordinates (avoids hammering Postgres every 5s) |
| `riders:heartbeats` | Sorted Set (`ZADD` / `ZSCORE` / `ZRANGEBYSCORE`) | Epoch ms of last ping; enforces 60s offline cutoff |
| `orders:track:{orderId}` | Pub/Sub channel | Multi-instance SSE fan-out for status, assignment, and location updates |
| `ratelimit:{bucket}:{identity}` | String counter + TTL | Fixed-window rate limiting (`auth`, `location`, `default`) |

---

## 3. Concurrency & Correctness Invariants

1. **Active Reservations ≤ Rider Capacity**
   - Every pending offer inserts a `rider_capacity_reservations` row with `status = 'OFFERED'`.
   - Accepting transitions `OFFERED → ACCEPTED` on the **same row** (no extra slot consumed).
   - Rejecting/expiring/delivering/cancelling transitions it to `RELEASED` or `EXPIRED` once.
   - Enforced at **three layers**: `FOR UPDATE SKIP LOCKED` in `dispatchOrder`, `enforce_rider_capacity` trigger on `rider_capacity_reservations`, and `enforce_rider_capacity_on_rider_update` trigger on `riders`.
2. **At Most One Pending Offer & One Active Assignment per Order**
   - Enforced by PostgreSQL partial unique indexes (`uq_rider_offers_one_pending_per_order` and `uq_rider_assignments_one_active_per_order`).
3. **Acceptance vs. Expiration Race**
   - Both `acceptOffer` and `expirePendingOffers` lock `rider_offers FOR UPDATE` and evaluate `expires_at <= NOW()` using PostgreSQL's clock.
   - On late `acceptOffer`/`rejectOffer`, expiration + reservation release + retry outbox insert **commit** before returning `409 Conflict` (`OFFER_EXPIRED`).
4. **Transactional Outbox & Reliable Messaging**
   - `READY` transitions write `orders.status = 'READY'` and an `outbox_events` row atomically.
   - Publisher uses `ConfirmChannel` (broker publisher confirms) and keeps failed rows `PENDING` with capped 60s exponential backoff so RabbitMQ outages never drop dispatch events.
   - Consumers are idempotent via DB state checks, partial unique indexes, and the `processed_messages` ledger.
5. **Payment Webhook Security**
   - `express.raw({ type: 'application/json' })` captures raw bytes before `express.json()`.
   - Verifies `HMAC-SHA256(secret, "<t>.<rawBody>")` using `crypto.timingSafeEqual`, rejects stale timestamps, verifies integer minor-unit amount, deduplicates `event_id` with `UNIQUE`, and keeps payment success separate from restaurant acceptance.

---

## 4. Key Engineering Trade-Offs

| Decision | Trade-Off & Rationale |
|---|---|
| **Raw SQL (`pg`) instead of an ORM** | Higher verbosity, but explicit `FOR UPDATE SKIP LOCKED`, partial unique indexes, triggers, and atomic transactions are first-class and predictable under high contention. |
| **PostgreSQL as lock/state authority + Redis for GEO/Pub/Sub** | Two datastores to operate, but keeps high-frequency 5s GPS pings off PostgreSQL while preserving ACID invariants for orders, offers, capacity, and payments. |
| **Modular Monolith (API + Worker from same codebase)** | Shares types, config, and domain services without microservice network overhead, while allowing API and worker processes to scale independently. |
| **`FOR UPDATE SKIP LOCKED` during candidate rider scan** | Prevents deadlocks across orders competing for overlapping riders; under heavy contention on a single rider, an order may defer to retry rather than blocking. |
| **Outbox stays `PENDING` with capped 60s backoff** | Guarantees no dispatch event is silently dropped during prolonged RabbitMQ outages, at the cost of continuing to log/retry until the broker recovers or an operator intervenes. |
| **Haversine × `1.35` road factor ETA** | Fast, zero external API cost, and deterministic; it is an approximation and intentionally does **not** claim turn-by-turn road routing accuracy. |
| **Dedicated Redis subscriber per SSE stream** | Simple isolation and clean teardown on disconnect; for tens of thousands of concurrent SSE connections on one node, a shared multiplexed subscriber would reduce Redis socket count. |
| **Deterministic fallback for AI Support** | Works cleanly without `OPENAI_API_KEY` and never fabricates status/ETA/location/delay causes; less conversational than an LLM when no key is configured. |
| **Rate limiter fails open on Redis error** | Preserves core API availability during a brief Redis hiccup, at the cost of temporarily bypassing rate limits. |

---

## 5. Exact Required Endpoints & AI Support Tools

### Required Evaluation Endpoints
- `POST /api/orders`
- `POST /api/orders/:id/status`
- `POST /api/riders/:id/location`
- `POST /api/riders/:id/offers/:offerId/accept`
- `GET /api/orders/:id`
- `GET /api/orders/:id/track`
- `POST /api/eval/actors` (gated by `EVAL_ACTORS_ENABLED`)
- `GET /api/riders/:id/offers` (exact shape: `{ "offers": [{ "offer_id": "...", "order_id": "..." }] }`)
- `POST /api/payments/webhook`
- `POST /api/support/ask`

### AI Support Tool Names (`src/support/supportService.ts`)
- `get_order_status`
- `get_rider_location`
- `calculate_order_eta`
- `get_order_timeline`
- `get_delay_events`
