# Tomato Live — Order Dispatch & Live Tracking Backend

Competition-grade modular monolith backend for the India AI Open / AccioJobs Software Engineer (Backend) challenge.

## Architecture

```mermaid
flowchart LR
  Client["Clients / Eval Runner"] --> API["Express API (src/server.ts)"]
  API --> PG[("PostgreSQL 16\n(Source of Truth)")]
  API --> Redis[("Redis 7\n(GEO + Heartbeats + Pub/Sub + Rate Limit)")]
  API -. "SSE /api/orders/:id/track" .-> Client

  Worker["Worker Process (src/worker.ts)"] --> Outbox["Outbox Publisher\n(FOR UPDATE SKIP LOCKED)"]
  Outbox --> PG
  Outbox --> RMQ["RabbitMQ 3.13\n(Durable Queue + DLQ)"]
  RMQ --> Dispatch["Dispatch Consumer"]
  Dispatch --> Redis
  Dispatch --> PG
  Worker --> Expire["Offer Expiration Loop\n(DB Clock + SKIP LOCKED)"]
  Expire --> PG
  Worker --> Cleanup["Stale Rider Cleanup"]
  Cleanup --> Redis
```

## Technology Stack

- **Runtime & Language:** Node.js 22 LTS, TypeScript (strict mode)
- **API:** Express 4, Zod validation, Swagger UI / OpenAPI 3 (`/docs`)
- **Database:** PostgreSQL 16 via `pg` (raw SQL, explicit transactions, triggers, partial unique indexes)
- **Geospatial & Realtime:** Redis 7 (`GEOADD`, `GEOSEARCH`, heartbeat ZSET, Pub/Sub for multi-instance SSE, rate limiting)
- **Messaging:** RabbitMQ 3.13 (`amqplib`, durable queues, persistent messages, DLQ)
- **Auth & Security:** JWT, bcrypt, HMAC-SHA256 raw-body payment webhooks with constant-time comparison
- **AI Support:** OpenAI SDK function/tool calling with deterministic DB-grounded fallback
- **Testing:** Vitest, Supertest, Testcontainers
- **Observability & Ops:** Pino structured logging (secret redaction), Docker + Docker Compose, GitHub Actions CI

## Key Concurrency Guarantees

1. **Idempotent Order Creation:** `UNIQUE (customer_id, idempotency_key)` + `INSERT ... ON CONFLICT DO NOTHING` + canonical `request_hash` verification.
2. **Authoritative State Machine:** Guarded SQL updates + row-level `FOR UPDATE` locking + PostgreSQL `BEFORE UPDATE` trigger (`enforce_order_status_transition`).
3. **One Pending Offer & One Active Assignment per Order:** Partial unique indexes:
   - `uq_rider_offers_one_pending_per_order` on `rider_offers(order_id) WHERE status = 'PENDING'`
   - `uq_rider_assignments_one_active_per_order` on `rider_assignments(order_id) WHERE status = 'ACTIVE'`
4. **Strict Rider Capacity (Pending + Accepted):** Every pending offer inserts a `rider_capacity_reservations` row (`OFFERED`). Acceptance transitions `OFFERED → ACCEPTED` without consuming an extra slot. Expiration/rejection releases it once. Enforced by row locking (`FOR UPDATE SKIP LOCKED`), a trigger on `rider_capacity_reservations` (`enforce_rider_capacity`), **and** a trigger on `riders` (`enforce_rider_capacity_on_rider_update`, blocking capacity reductions below active reservations).
5. **Acceptance vs. Expiration Race:** Both `acceptOffer` and `rejectOffer` lock `rider_offers FOR UPDATE` and check PostgreSQL's authoritative `NOW()` clock. If an offer has already expired, the expiration, capacity release, and retry outbox event **commit** before returning `409 Conflict` (`OFFER_EXPIRED`).
6. **Transactional Outbox & Reliable RabbitMQ:** `READY` transitions commit order status + `outbox_events` row atomically. The publisher uses `ConfirmChannel` (broker publisher confirms) with `FOR UPDATE SKIP LOCKED` and retains failed events as `PENDING` with capped 60s exponential backoff so extended broker outages never permanently lose dispatch events. The dispatch consumer auto-reconnects on channel close and records `messageId` in `processed_messages` alongside idempotent DB state checks.
7. **Payment Webhook Security:** `express.raw({ type: 'application/json' })` captures raw bytes before `express.json()`. Verifies `HMAC-SHA256(secret, "<t>.<rawBody>")` using `crypto.timingSafeEqual`, rejects stale timestamps, verifies amount in integer minor units, and deduplicates `event_id` with a `UNIQUE` DB constraint.

## Quick Start (Docker Compose)

```bash
cp .env.example .env
docker compose up --build
```

- Service Info: `http://localhost:3000/`
- API: `http://localhost:3000`
- Swagger UI: `http://localhost:3000/docs`
- Health / Readiness: `http://localhost:3000/health` | `http://localhost:3000/ready`
- RabbitMQ Management: `http://localhost:15672` (`tomato` / `tomato_dev_password`)

## Live Deployment

- **Base URL:** `https://tomatoliveaiopen.duckdns.org` (`GET /` returns service status & links)
- **Swagger UI:** `https://tomatoliveaiopen.duckdns.org/docs`
- **Health / Readiness:** `https://tomatoliveaiopen.duckdns.org/health` | `https://tomatoliveaiopen.duckdns.org/ready`
- **Verified on AWS EC2 (HTTPS via Nginx + Let's Encrypt):**
  - 20-order smoke test: `20/20` created, dispatched, and assigned (`0` double assignments, `0` capacity violations, `0` failed ops).
  - 200-order load test: `200/200` created and dispatched (`0` double assignments, `0` capacity violations, `0` failed ops, `779/779` outbox events published, expired offers cleanly released by expiration worker).

## Environment Variables

| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP server port | `3000` |
| `DATABASE_URL` | PostgreSQL connection URI | `postgres://tomato:tomato_dev_password@localhost:5432/tomato_live` |
| `REDIS_URL` | Redis connection URI | `redis://localhost:6379` |
| `RABBITMQ_URL` | RabbitMQ AMQP URI | `amqp://tomato:tomato_dev_password@localhost:5672` |
| `JWT_SECRET` | Secret for signing JWTs | required in prod |
| `PAYMENT_WEBHOOK_SECRET` | Webhook HMAC secret | `whsec_aiopen_r2_test` |
| `EVAL_ACTORS_ENABLED` | Enables `POST /api/eval/actors` | `false` (`true` in compose) |
| `RATE_LIMIT_ENABLED` | Enables Redis-backed rate limiting (forwarded by compose; `/api/eval` exempted) | `true` |
| `RATE_LIMIT_DEFAULT_MAX` | Max requests per window for default API bucket (per IP before auth) | `200` |
| `RATE_LIMIT_LOCATION_MAX` | Max requests per window for rider location pings | `120` |
| `OPENAI_API_KEY` | Optional OpenAI key (falls back to deterministic DB mode) | `""` |

## Evaluation Hooks

### Create Actors (`POST /api/eval/actors`)
Enabled only when `EVAL_ACTORS_ENABLED=true` (returns `404` otherwise). Seeds genuine DB records, default menu items, JWT tokens, and fresh Redis GEO locations.

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":100,"restaurants":10,"customers":50,"near":{"lat":31.224,"lng":75.701},"rider_capacity":2}'
```

### Rider Pending Offers (`GET /api/riders/:id/offers`)
Returns exact contract:
```json
{ "offers": [ { "offer_id": "...", "order_id": "..." } ] }
```

### Payment Webhook Signing Example
```ts
const timestamp = Math.floor(Date.now() / 1000);
const rawBody = JSON.stringify({
  id: 'evt_unique_123',
  type: 'payment.succeeded',
  data: { order_id: '<order_uuid>', amount: 250.00 }
});
const hmac = crypto.createHmac('sha256', 'whsec_aiopen_r2_test')
  .update(`${timestamp}.${rawBody}`)
  .digest('hex');
// Header: X-Signature: t=<timestamp>,v1=<hmac>
```

## Location Scaling & ETA Assumptions

- Five-second GPS pings are written exclusively to Redis (`GEOADD riders:locations`, `ZADD riders:heartbeats`), never to PostgreSQL.
- Riders without a heartbeat for `RIDER_OFFLINE_THRESHOLD_SECONDS` (60s) are excluded from dispatch and purged by the periodic cleanup loop.
- ETA uses Haversine straight-line distance multiplied by `ROAD_DISTANCE_FACTOR` (`1.35`) divided by `AVG_RIDER_SPEED_KMH` (`25`). Before pickup it sums rider→restaurant + restaurant→customer; after pickup it computes rider→customer. This is an approximation and does **not** claim road-routing accuracy.

## Running Tests & Simulator

```bash
npm run typecheck
npm run lint
npm run build
npm run test:unit
npm run test:concurrency   # Uses Testcontainers or existing TEST_DATABASE_URL
npm run simulate           # 100 riders, 200 concurrent orders
npm run load-test          # 100 riders, 300 concurrent orders
```

## Evaluation Criteria Checklist

- [x] M1: JWT auth + 4 roles + resource ownership + consistent error format + Zod validation
- [x] M2: Order state machine + DB-backed `Idempotency-Key` + server-side minor-unit totals
- [x] M3: Redis GEO location ingestion + 60s heartbeat offline detection + stale cleanup
- [x] M4: Transactional outbox + RabbitMQ durable queue + capacity reservations + DB triggers + 30s expiration worker + exact `GET /api/riders/:id/offers` shape
- [x] M5: SSE live tracking via Redis Pub/Sub + Haversine-adjusted ETA
- [x] M6: Raw-body HMAC-SHA256 payment webhook + timestamp tolerance + replay protection + amount check + unpaid order acceptance block
- [x] M7: Grounded AI support with OpenAI tool calling + deterministic DB fallback + delay classifier
- [x] Eval hook `POST /api/eval/actors` gated by `EVAL_ACTORS_ENABLED`
- [x] OpenAPI 3 / Swagger UI at `/docs`
- [x] Bonus: Redis-backed rate limiting (auth, location, default buckets)
- [x] Docker Compose + GitHub Actions CI + Load Simulator

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full system diagram, ER data model, concurrency invariants, and engineering trade-offs.

## Test Logins (Seeded via `npm run seed`)

Run `npm run seed` after migrations to create these local accounts and 5 nearby riders in Redis GEO:

| Role | Email | Password | Notes |
|---|---|---|---|
| `ADMIN` | `admin@tomato.local` | `admin_password_123` | Full read access + delay summary |
| `RESTAURANT` | `bistro@tomato.local` | `restaurant_password_123` | Tomato Bistro with 3 seeded menu items |
| `CUSTOMER` | `customer@tomato.local` | `customer_password_123` | Demo customer account |
| `RIDER` | `rider1@tomato.local` … `rider5@tomato.local` | `rider_password_123` | 5 riders, capacity `2`, seeded near `(31.224, 75.701)` |

For automated evaluation, use `POST /api/eval/actors` (when `EVAL_ACTORS_ENABLED=true`) instead of seeded logins.

## Feature Status

| Area | Status | Notes |
|---|---|---|
| M1: Auth, Roles, Ownership, Validation | **Implemented & Verified** | JWT + bcrypt + 4 roles + Zod + consistent error envelopes |
| M2: Orders, State Machine, Idempotency | **Implemented & Verified** | DB trigger + `Idempotency-Key` + `BIGINT` minor units (10-way race tested) |
| M3: Redis GEO Location & Offline Detection | **Implemented & Verified** | `GEOADD`/`GEOSEARCH` + 60s heartbeat cutoff + stale cleanup |
| M4: Outbox, RabbitMQ, Capacity, Expiration | **Implemented & Verified** | `ConfirmChannel`, auto-reconnect, `processed_messages`, `001` & `002` capacity triggers, lazy-expire commit-before-409, exact `GET /api/riders/:id/offers` shape |
| M5: SSE Live Tracking & ETA | **Implemented (Proxy Live-Test Unverified)** | Redis Pub/Sub SSE + `X-Accel-Buffering: no` + early-disconnect cleanup + Haversine-adjusted ETA |
| M6: Raw-Body HMAC Payment Webhooks | **Implemented & Verified** | Exact `<t>.<rawBody>`, `timingSafeEqual`, timestamp tolerance, 10-way replay tested, separate from restaurant acceptance |
| M7: Grounded AI Support & Delay Classifier | **Implemented (Deterministic Fallback Verified)** | Tool names: `get_order_status`, `get_rider_location`, `calculate_order_eta`, `get_order_timeline`, `get_delay_events`; live OpenAI call requires `OPENAI_API_KEY` |
| Bonus: Redis Rate Limiting | **Implemented** | `auth`, `location`, and `default` fixed-window buckets (fails open if Redis is unavailable) |
| OpenAPI 3 / Swagger UI (`/docs`) | **Implemented** | Interactive spec served at `/docs` and `/docs/openapi.json` |
| Full `docker compose up` + `npm run simulate` | **Not Run in Audit Session** | Individual Postgres, Redis, and RabbitMQ Testcontainers suites passed (30/30 total tests) |

## AI Usage Log

| Phase | How AI Was Used | Human / Test Verification |
|---|---|---|
| Initial Scaffold | Assisted with Express + TypeScript module layout, SQL schema, OpenAPI spec, Dockerfile, and GitHub Actions workflow. | Reviewed contracts, schema constraints, and `.env.example` defaults. |
| Deep Engineering Audit | Audited source, migrations, triggers, workers, and tests against the India AI Open / AccioJobs rubric; identified lazy-expiration rollback bug, missing RabbitMQ publisher confirms, missing `riders.capacity` update trigger, outbox permanent-`FAILED` cap, dynamic env reload bug, consumer reconnect gap, and SSE cleanup/error gaps. | Verified with `npm run typecheck`, `npm run lint`, `npm run build`, 17 unit tests, 10 Testcontainers PostgreSQL concurrency tests, and 3 Testcontainers Postgres+Redis+RabbitMQ+API integration tests (30/30 passing). |
| Documentation | Generated and aligned `ARCHITECTURE.md` and `README.md` sections (test logins, feature status, exact endpoints/tools, AI usage log). | Verified every login, endpoint path, and tool name directly against repository source files. |
