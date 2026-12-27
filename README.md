# Tomato Live — order dispatch & live tracking backend

Queue-driven dispatch that **cannot** double-assign (enforced by Postgres constraints, not just code), Redis-GEO rider locations with 60 s offline detection, realtime tracking over SSE + WebSocket with a stage-aware ETA, HMAC-signed idempotent payment webhooks, and a grounded AI support agent (Claude tool use + guardrail + deterministic fallback). One deployable, clear modules.

| | |
|---|---|
| **Live API** | https://tomato-live-sjjd.onrender.com (see [Deployment](#deployment)) |
| **OpenAPI docs** | [`/docs`](https://tomato-live-sjjd.onrender.com/docs) |
| **Live control room** (map, invariants, simulator button) | [`/`](https://tomato-live-sjjd.onrender.com/) |
| **Architecture** | [ARCHITECTURE.md](ARCHITECTURE.md) |

> Verified at the grader's scale: **100 moving riders, 300 orders in 2 minutes → 0 errors, 0 double assignments, 0 riders over capacity, 0 counter drift** (local, p50 assignment 2.8 s), and **200 orders / 100 riders against the live deployment → audit clean, p50 3.6 s** (see [Results](#results)).

---

## Required contract (kept exactly)

| Endpoint | Notes |
|---|---|
| `POST /api/orders` + `Idempotency-Key` header | customer JWT. 201 new, 200 replay (`Idempotent-Replayed: true`), 422 same key + different body |
| `POST /api/orders/:id/status` | `{"status": "ACCEPTED" \| "READY" \| "PICKED_UP" \| "DELIVERED" \| "CANCELLED", "reason"?}` |
| `POST /api/riders/:id/location` | `{"lat", "lng", "heading"?, "speed"?}` every ~5 s |
| `POST /api/riders/:id/offers/:offerId/accept` | 200, or 409 `OFFER_EXPIRED` after 30 s |
| `GET /api/orders/:id` | `id`, `status`, `total`, rider location, live `eta` |
| `GET /api/orders/:id/track` | **SSE** (`?token=` supported). WebSocket alternative: `GET /api/ws?token=` |
| `POST /api/eval/actors` | test hook, enabled with `EVAL_ENABLED=true` |
| `GET /api/riders/:id/offers` | `{"offers": [{"offer_id", "order_id", ...}]}` |
| `POST /api/payments/webhook` | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`, secret `whsec_aiopen_r2_test` |
| `POST /api/support/ask` | `{"order_id", "question"}` → grounded answer + tool-call trace |
| `GET /docs` | Swagger UI (OpenAPI 3) |

Extra endpoints: `GET /api/riders/:id` (online/offline, last ping, load), `POST /api/riders/:id/offers/:offerId/reject`, `GET /api/riders/:id/stream` (SSE offers push), `GET /api/orders/:id/events` (audit timeline), `POST /api/support/classify-delay`, `GET /api/support/delays` (ops), `GET /api/admin/audit` (invariant proof), `GET /api/admin/metrics`, `GET /api/admin/stream` (ops SSE), `GET /api/surge`, `POST /api/payments/mock/:orderId/pay` (mock provider), `POST /api/auth/login|register`, `GET /api/health`.

**Error format (every error):** `{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": {...}, "request_id": "..."}}`

## Test logins

| Role | Email | Password |
|---|---|---|
| admin (ops) | `admin@tomato.dev` | `admin123` |
| customer | `customer@tomato.dev` | `customer123` |
| restaurant | `restaurant@tomato.dev` | `restaurant123` |
| rider | `rider@tomato.dev` | `rider123` |

`POST /api/auth/login` → `{token}`. Or create any number of actors with `POST /api/eval/actors`.

## Feature status

| # | Requirement | Status | Where |
|---|---|---|---|
| M1 | JWT auth, 4 roles, validation, one error format | ✅ | `src/lib/auth.ts`, `src/app.ts` (error handler), route JSON schemas |
| M2 | Legal-only state machine + cancellation rules, idempotent creation | ✅ | `src/modules/orders/stateMachine.ts`, `service.ts` (UNIQUE `(customer_id, idempotency_key)`) |
| M3 | Redis GEO pings, nearest queries, 60 s offline | ✅ | `src/lib/locationStore.ts` (one Lua call per ping), sweeper |
| M4 | Async queue dispatch, nearest rider in radius, 30 s accept window, race-safe | ✅ | `src/modules/dispatch/dispatcher.ts`, `src/lib/queue.ts`, DB constraints |
| M5 | Live tracking + updating ETA | ✅ | SSE `/track`, WebSocket `/api/ws`, `src/modules/tracking/eta.ts` |
| M6 | Signed webhook, replay-safe, idempotent, accept only after payment | ✅ | `src/modules/payments/*` |
| M7 | AI support with tool calls, never invents status; delay classification | ✅ | `src/modules/support/*` |
| G1 | Integration tests for dispatch races | ✅ | `test/dispatch.test.ts` (9 race/integration tests) + `test/unit.test.ts` |
| G2 | Simulator: 200 orders, 100 moving riders | ✅ | `scripts/simulate.ts` (+ in-app "Run demo" button) |
| Bonus | Batching 2 orders on one route | ✅ | `findCandidates()` — same-restaurant-area + same-direction compatibility |
| Bonus | Surge-aware assignment (+ surge pricing) | ✅ | `pricing.ts` demand/supply multiplier; widens radius sooner, prefers batching under surge |
| Bonus | Rate limiting | ✅ | `@fastify/rate-limit`, Redis-backed, per user (JWT) else per IP; stricter on login/AI |
| Extra | Live ops control room (map, invariants, simulator) | ✅ | `public/index.html` |
| Extra | Customer tracking page + support chat | ✅ | `/?order=<id>&token=<customer JWT>` |
| Extra | Invariant audit endpoint | ✅ | `GET /api/admin/audit` |

## The three walkthrough questions

**1. How is double assignment prevented?** Layered, with the database as the final arbiter:
- Every decision about an order (offer, accept, expire, reject, cancel) first takes the **order row lock** (`SELECT … FOR UPDATE`), then the offer, then the rider row — one global lock order, so decisions on one order serialise and there are no deadlocks (deadlock/serialization victims are retried anyway).
- **Partial unique indexes**: at most one `PENDING` offer per order and at most one `ACCEPTED` offer per order. A second assignment is not "unlikely", it is a constraint violation.
- **Capacity** is a counter pair on the rider with `CHECK (active_orders + pending_offers <= capacity)`. Offering reserves a slot with a conditional `UPDATE … WHERE active_orders + pending_offers < capacity`; two dispatchers can't both take the last slot.
- Accept is a single conditional `UPDATE offers SET status='ACCEPTED' WHERE id=$1 AND rider_id=$2 AND status='PENDING' AND expires_at > now()` plus `UPDATE orders SET rider_id=… WHERE rider_id IS NULL`. Repeating it is idempotent (200 `already_accepted`).
- Proved by tests (20 parallel dispatchers → 1 offer; 15 concurrent accepts → 1 assignment; 160 orders × hostile double-accepting riders → audit clean) and by `GET /api/admin/audit`, which re-derives the invariants from data.

**2. What happens when a rider accepts after the timeout?** The accept's `expires_at > now()` check uses the **database clock**, so a late accept updates 0 rows and gets **409 `OFFER_EXPIRED`** — even if the expiry job hasn't run yet. In that case the accept transaction itself marks the offer `EXPIRED`, releases the rider's reserved slot and enqueues the re-dispatch atomically. Normally the `offer_expire` job (scheduled in the same transaction that created the offer, at `expires_at`) has already done this and the order is on its way to the next nearest rider; the late rider is excluded from re-offers of that order for 90 s. Accept and expiry racing each other are serialised by the order lock: the test suite runs that race repeatedly and asserts the offer is never both expired and assigned.

**3. How do location writes scale?** Pings never touch Postgres. Each ping is **one Redis round trip** (a Lua script doing `GEOADD geo:riders` + `ZADD seen:riders <ts>` + `HSET rider:{id}`), with ioredis auto-pipelining coalescing concurrent pings. 100 k riders at one ping / 5 s is 20 k ops/s — a single Redis node handles that; beyond it, shard by city/geohash prefix (keys are already per-city-ready). Offline detection is one `ZRANGEBYSCORE seen:riders -inf now-60s` every 3 s instead of per-rider timers. Fan-out to trackers reads a cached order snapshot (`snap:{id}`) and publishes to Redis pub/sub, so it is also Postgres-free; API instances are stateless and scale horizontally behind the pub/sub bus.

## Run it locally

Requirements: Node 20+. Postgres 14+ (Redis optional locally — without `REDIS_URL` an in-memory location store/bus is used).

```bash
npm install
cp .env.example .env            # edit DATABASE_URL / REDIS_URL if needed

# Option A — no Docker: real Postgres from npm (embedded binaries), port 5433
npx tsx scripts/local-db.ts &   # creates databases tomato + tomato_test
EVAL_ENABLED=true npm run dev   # http://localhost:3000/docs

# Option B — Docker: Postgres + Redis + API
docker compose up --build
```

Migrations run automatically at boot (advisory-locked, safe with several instances). Demo users are seeded.

### Verify

```bash
npm test                                              # unit + dispatch race integration tests (uses tomato_test DB)
npx tsx scripts/smoke.ts                              # end-to-end contract check against BASE_URL (default localhost:3000)
ORDERS=300 RIDERS=100 DURATION=120 npm run simulate   # grader-scale simulation + invariant audit
BASE_URL=https://tomato-live-sjjd.onrender.com npx tsx scripts/smoke.ts   # same checks against the live deployment
```

## Realtime tracking

**SSE** — `GET /api/orders/:id/track` (header `Authorization: Bearer` or `?token=`):

```js
const es = new EventSource(`/api/orders/${id}/track?token=${jwt}`);
es.addEventListener('snapshot', e => …); // full order view on connect
es.addEventListener('location', e => …); // {rider:{lat,lng,heading,speed_mps}, eta:{eta_seconds, eta_at, stage, is_late}} every ping (~5 s)
es.addEventListener('status',   e => …); // {status, previous_status, eta}
es.addEventListener('assigned', e => …); // rider assigned
es.addEventListener('dispatch', e => …); // {state: offered|reassigning}
es.addEventListener('eta',      e => …); // periodic refresh every 15 s
```
Closes after `DELIVERED`/`CANCELLED`; heartbeats every 15 s.

**WebSocket** — `ws(s)://host/api/ws?token=JWT`, then send `{"action":"subscribe","order_id":"…"}` (many orders per socket); receives the same event objects (`type` field).

**ETA** is stage-aware: preparing (remaining prep time, rider travels meanwhile) → finding rider → rider→restaurant + handover + restaurant→customer → rider→customer. Distances are haversine × road factor 1.3; speed is the rider's smoothed observed speed (EWMA of ping deltas), clamped to 3–12 m/s, with 5.5 m/s (~20 km/h) default for stationary riders. Every ETA carries `is_late` vs the `promised_at` given at order time.

## Payments

`payment.succeeded` → verified on the **raw bytes**: HMAC-SHA256 constant-time compare (any `v1` accepted, for secret rotation), timestamp within ±300 s, then in one transaction: insert the event (PK = event id, UNIQUE signature) and apply the effect.
- forged signature → **401 `SIGNATURE_INVALID`**; stale/old timestamp → **400 `SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE`**
- byte-identical replay (same signature seen before) → **409 `WEBHOOK_REPLAYED`**
- provider retry (same event id, re-signed) → **200 `duplicate: true`**, effect applied once
- `data.amount` must equal the order `total` (major or minor units) → else 422 `PAYMENT_AMOUNT_MISMATCH`
- Restaurant `ACCEPTED` is refused (409 `PAYMENT_NOT_COMPLETED`) until payment succeeded. (`AUTO_ACCEPT_ON_PAYMENT=true` makes the webhook accept automatically.) Payment for a cancelled order is marked `REFUNDED`.

## AI support

`POST /api/support/ask {"order_id", "question"}`. Claude (`claude-opus-5-5`, low effort) runs a tool-use loop over `get_order_status`, `get_eta`, `get_rider_location`, `get_order_timeline`, `classify_delay` — the order id is **bound server-side** to the order the caller may see, so prompt injection can't read other orders. Grounding guarantees:
1. the model must call tools (an answer without tool calls is discarded);
2. a **guardrail** rejects any answer asserting a status that contradicts the database (e.g. "delivered" while `PICKED_UP`), replacing it with a template answer built only from tool output;
3. without `ANTHROPIC_API_KEY` (or if the API fails) a deterministic rules engine calls the same tools and answers from them.
The response includes `tool_calls` (full trace), `facts` (ground truth) and `engine`.
**Delay classification for ops** (`/api/support/classify-delay`, `/api/support/delays`) is deterministic and evidence-backed: `KITCHEN_PREP_DELAY`, `NO_RIDER_AVAILABLE`, `OFFERS_DECLINED_OR_TIMED_OUT`, `RIDER_UNREACHABLE`, `RIDER_DELAYED_TO_PICKUP`, `DELIVERY_LEG_SLOW`, `RESTAURANT_ACCEPTANCE_DELAY`, `PAYMENT_PENDING`, `HIGH_DEMAND_SURGE` — each with the timestamps/counts it came from.

## Results

Local run, `ORDERS=300 RIDERS=100 DURATION=120 npm run simulate` (riders move, ping every 5 s, ignore 8 % of offers and decline 4 %):

```
created 300 · paid 300 · ready 300 · accepted offers 232 · ignored→expired 20 · rejected 7 · errors 0 · pings 5306
audit: orders_with_two_accepted_offers 0, orders_whose_rider_differs_from_accepted_offer 0,
       riders_over_capacity 0, rider_counter_drift 0, orders_with_multiple_live_offers 0
assignment latency p50 2.8 s (p95 is queueing: 300 orders > 100 riders × capacity 2)
batched offers 134
```

Live run against the deployment (Render free + Neon free + Render Key Value), from a laptop in India, `BASE_URL=https://tomato-live-sjjd.onrender.com ORDERS=200 RIDERS=100 DURATION=120 npm run simulate`:

```
created 200 · paid 200 · ready 200 · accepted offers 195 · ignored→expired 16 · rejected 10 · pings 5278
errors 1 (one client-side "fetch failed" on a location ping out of ~5,700 requests)
audit: orders_with_two_accepted_offers 0, orders_whose_rider_differs_from_accepted_offer 0,
       riders_over_capacity 0, rider_counter_drift 0, orders_with_multiple_live_offers 0
assignment latency p50 3.6 s · batched offers 115
```

`BASE_URL=https://tomato-live-sjjd.onrender.com npx tsx scripts/smoke.ts` passes all 29 contract checks against the live deployment.

## Deployment

Render (web service + free Redis via `render.yaml` Blueprint, region Singapore) + Neon Postgres (free, does not expire). Env vars: see `.env.example`. The server pings its own public URL (`RENDER_EXTERNAL_URL`) `/health` every 10 minutes, and a GitHub Actions workflow (`keepalive.yml`, repo variable `LIVE_URL`) does the same as a backup, so the free instance never sleeps; `/health` touches neither Postgres nor Redis, and the job queue is event-driven (sleeps until the next scheduled job), so an idle deployment issues no Postgres queries and Neon can scale to zero.

## Project layout

```
src/
  server.ts            boot: migrate, seed, HTTP, workers, sweeper, graceful shutdown
  app.ts               Fastify: error format, rate limit, OpenAPI, static, routes
  config.ts  db.ts  context.ts
  lib/                 auth (JWT/roles), errors, geo, queue (Postgres SKIP LOCKED), locationStore (Redis GEO | memory), bus (pub/sub), sse, snapshots
  modules/
    orders/            state machine, idempotent create, transitions, pricing/surge, routes (+SSE/WS tracking)
    dispatch/          candidate ranking, offers, accept/reject/expire, sweeper
    riders/            location ingestion + tracker fan-out, offers, rider stream
    tracking/eta.ts    stage-aware ETA
    payments/          HMAC verification, webhook processing, mock provider
    support/           Claude tool-use agent, tools, delay classifier, guardrail
    eval/              /api/eval/actors, in-process simulator endpoints
    admin/             audit, metrics, ops stream
  sim/simulator.ts     traffic simulator (CLI + in-app)
migrations/001_init.sql   schema + invariants
test/                     unit + race integration tests
scripts/                  simulate, smoke, local-db
public/index.html         ops control room + customer tracking page
```

## AI usage log

This project was built with **Claude Code (Claude Opus 5.5)** as an AI pair programmer, working from the brief.
- **Architecture & code:** the AI proposed the architecture (Postgres as the assignment arbiter via partial unique indexes, a CHECK-constrained capacity counter and a fixed order→offer→rider lock order; a Postgres outbox job queue; Redis GEO for pings) and wrote the first drafts of all modules, tests, simulator and docs. Every module was then run, tested and reviewed against the brief.
- **Verification:** all results in this README come from real runs — `npm test` (14 tests incl. 9 race/integration tests on real Postgres), `scripts/smoke.ts` (end-to-end contract) and the 300-order / 100-rider simulation.
- **Bugs found by those runs and fixed:** (1) the first 3 km dispatch ring could be empty and the radius only widened after a 1 s backoff — now widened within the same job; (2) after making the queue event-driven (so serverless Postgres can scale to zero), an enqueue inside a transaction could wake the worker before COMMIT — fixed with a short post-wake re-check window; (3) Ajv strict mode rejected OpenAPI `example` keywords.
- **AI inside the product:** `/api/support/ask` uses the Anthropic SDK (manual tool-use loop). A status guardrail and a deterministic rules engine ensure answers never depend on the model being truthful.
