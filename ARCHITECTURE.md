# Architecture

## 1. Shape

One deployable (Node 22 + TypeScript + Fastify) with clearly separated modules, two backing stores, and in-process background workers. API instances are stateless; any number can run behind a load balancer.

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app]
    R[Rider app]
    K[Restaurant app]
    P[Payment provider]
    O[Ops dashboard]
  end
  subgraph API["Tomato Live - Fastify, stateless, N instances"]
    OA["Orders API<br/>state machine, idempotency"]
    LI[Location ingestion]
    PW["Payment webhook<br/>HMAC + replay guard"]
    RT["Realtime gateway<br/>SSE + WebSocket"]
    SA["AI support<br/>Claude tool use + guardrail"]
    subgraph W[Workers]
      DQ["Dispatch workers<br/>SKIP LOCKED"]
      SW["Sweeper<br/>offline, overdue, stranded"]
    end
  end
  PG[("Postgres<br/>orders, offers, events,<br/>payments, jobs queue")]
  RD[("Redis<br/>GEO + last-seen ZSET,<br/>snapshots, pub/sub, rate limits")]
  C -->|POST /orders| OA
  OA --> PG
  K -->|status| OA
  OA -->|"READY: enqueue dispatch in same tx"| PG
  PG -->|claim jobs| DQ
  DQ -->|GEOSEARCH nearest| RD
  DQ -->|"offer + reserve slot"| PG
  R -->|"ping every 5s"| LI
  LI -->|"1 Lua call"| RD
  LI -->|"publish location + ETA"| RD
  R -->|accept| OA
  P -->|signed webhook| PW
  PW --> PG
  RD -->|pub/sub| RT
  RT -->|events| C
  RT --> O
  SA -->|tools| PG
  SA --> RD
  SW --> RD
  SW --> PG
```

ASCII view of the hot paths:

```
 rider ping (every 5 s) ──► POST /riders/:id/location ──► Redis Lua: GEOADD + ZADD seen + HSET  (no Postgres)
                                                     └──► rider:{id}:orders → snap:{order} → ETA → PUBLISH order:{id}
 order READY ──► tx{ UPDATE orders ; INSERT jobs(dispatch) } ──► worker (SKIP LOCKED) ──► GEOSEARCH nearest
                                                     ──► tx{ lock order ; reserve rider slot ; INSERT offer ; INSERT jobs(offer_expire @ expires_at) }
 rider accept ──► tx{ lock order ; UPDATE offer WHERE PENDING AND expires_at > now() ; move slot reserved→active ; SET orders.rider_id WHERE NULL }
 offer_expire job ──► tx{ lock order ; UPDATE offer WHERE PENDING AND expires_at <= now() ; release slot ; INSERT jobs(dispatch) }
```

## 2. Modules

| Module | Responsibility |
|---|---|
| `orders` | Idempotent creation, pricing (+surge), legal-only transitions with role rules, side effects in the same transaction (dispatch enqueue, capacity release, offer cancellation, refund marking) |
| `dispatch` | Candidate ranking (online, nearest-first ring search, capacity, batch compatibility, surge weighting), offer creation, accept/reject/expire, periodic sweeper |
| `riders` | Ping validation + ingestion, fan-out of location + ETA to trackers, rider status, offers list, rider push stream |
| `tracking` | ETA model; SSE `/api/orders/:id/track`, WebSocket `/api/ws` |
| `payments` | Raw-body HMAC verification, replay detection, idempotent processing, mock provider |
| `support` | Claude tool-use agent, tools bound to the authorised order, status-contradiction guardrail, deterministic delay classifier |
| `eval`, `admin` | Test hooks + in-process simulator; invariant audit, metrics, ops stream |
| `lib/queue` | Durable Postgres job queue (outbox, SKIP LOCKED, leases, backoff, dead-letter, dedupe) |
| `lib/locationStore`, `lib/bus` | Redis GEO store / pub-sub, with in-memory implementations for single-process dev & tests |

## 3. Data model

```
users(id, role[customer|restaurant|rider|admin], name, email?, password_hash?, lat?, lng?)
riders(id → users, capacity, active_orders, pending_offers,
       CHECK active_orders + pending_offers <= capacity)                       ← capacity invariant
orders(id, customer_id, restaurant_id, rider_id?, status, payment_status, items jsonb,
       subtotal, delivery_fee, surge_multiplier, total, pickup/dropoff lat/lng,
       idempotency_key, request_hash, dispatch_attempts, promised_at, *_at timestamps,
       UNIQUE(customer_id, idempotency_key),                                    ← idempotent create
       CHECK status ∉ {PICKED_UP, DELIVERED} OR rider_id IS NOT NULL)
offers(id, order_id, rider_id, status[PENDING|ACCEPTED|REJECTED|EXPIRED|CANCELLED], distance_m, batched, expires_at, responded_at)
   UNIQUE(order_id) WHERE status='PENDING'                                       ← one live offer per order
   UNIQUE(order_id) WHERE status='ACCEPTED'                                      ← never two riders per order
order_events(id, order_id, type, actor_role, actor_id, data jsonb, created_at)   ← audit trail; feeds AI support + delay classifier
payment_events(id PK = provider event id, type, order_id, amount, signature UNIQUE, outcome)  ← idempotency + replay guard
jobs(id, kind, payload, dedupe_key UNIQUE (partial), run_at, attempts, max_attempts, locked_until, last_error, dead)

Redis:  geo:riders (GEO, online riders) · seen:riders (ZSET riderId→last ping ms) · rider:{id} (HASH lat,lng,ts,hdg,spd)
        rider:{id}:orders (SET) · snap:{orderId} (ETA inputs) · channels order:{id}, rider:{id}, ops · tomato-rl:* (rate limits)
```

### Order state machine

```
PLACED ──(restaurant, requires PAID)──► ACCEPTED ──(restaurant)──► READY ──(assigned rider)──► PICKED_UP ──(assigned rider)──► DELIVERED
  │                                         │                         │                            │
  └──────── CANCELLED ◄─────────────────────┴─────────────────────────┴────────────────────────────┘
  customer: from PLACED, ACCEPTED · restaurant: from PLACED, ACCEPTED, READY · admin: any non-terminal · rider: never
```
Rider assignment is a property of a READY order (`rider_id`), not a separate status, so the required five statuses stay exact. Everything else → 409 `ILLEGAL_TRANSITION` with the allowed edges in `details`.

## 4. Dispatch in detail

1. **Trigger.** `→ READY` inserts a `dispatch` job in the *same* transaction (transactional outbox): it can't be lost, and can't run before the commit. The queue worker is woken in-process immediately.
2. **Candidates.** `GEOSEARCH` rings of 3 → 5 → 8 → 12 km around the pickup (widened within the same job; surge starts one ring wider). Filter: last ping < 60 s, spare capacity, not recently expired/declined for this order. Free riders rank by distance. Riders already carrying an order rank in only if the new order **batches** onto their route (their orders not yet picked up, restaurants ≤ 1.5 km apart, customers ≤ 3 km apart); under surge (≥ 1.3×) batching is preferred to keep free riders for orders nobody else can serve.
3. **Offer.** One transaction: lock order → verify still READY/unassigned/no live offer → conditional `UPDATE riders … pending_offers+1 WHERE load < capacity` → `INSERT offer` (expires `now() + 30 s`, DB clock) → `INSERT offer_expire job @ expires_at`. A full rider just means "try the next candidate".
4. **No one available.** `dispatch_attempts++`, a `NO_RIDER_AVAILABLE` event (feeds delay classification) and a retry with backoff 1 s, 2 s, 4 s, then every 5 s.
5. **Accept / reject / expire** as in the README walkthrough. Reject and expire both re-enqueue dispatch atomically.
6. **Safety net.** The sweeper (every 3 s) takes riders silent > 60 s offline (`ZRANGEBYSCORE` + `ZREM` from GEO), expires their live offers, logs `RIDER_WENT_OFFLINE` on orders they carry, expires any overdue offers (if a job was lost), and re-enqueues READY orders that have no live offer and no queued job.

**Why Postgres is the arbiter (and not Redis locks):** assignment must be durable and consistent with the order row; a Redis lock can expire mid-operation or be lost on failover, after which two writers can both "own" the order. Constraints + row locks inside one ACID transaction are both simpler to reason about and verifiable after the fact (`GET /api/admin/audit`).

## 5. Location ingestion & scaling

- One Redis round trip per ping (Lua script), auto-pipelined; no Postgres on the hot path. The rider JWT authorises the write without a DB lookup.
- Online set = GEO set; offline detection is a single range query on a ZSET of last-seen timestamps, not N timers.
- Speed is smoothed (EWMA of ping deltas) for the ETA; heading/speed from the device are used when sent.
- Tracker fan-out uses cached `snap:{order}` and pub/sub, so it's also Postgres-free.
- Scale-out path: shard Redis by city (keys are city-agnostic today; prefix with a city id), partition the GEO set by geohash cell for very dense cities, keep API nodes stateless. 50 k orders/day ≈ 0.6 orders/s average, ~5/s peak — the dispatch path is far from any Postgres limit; pings dominate and live entirely in Redis.

## 6. Realtime

SSE is the primary channel (works through proxies, auto-reconnect, `?token=` because EventSource can't set headers); WebSocket at `/api/ws` multiplexes many orders per socket. Both subscribe to `order:{id}` on the bus — Redis pub/sub across instances, an in-process emitter in single-process mode — so a ping received by instance A reaches a customer connected to instance B. Each event carries a recomputed ETA; a 15 s periodic `eta` event keeps it moving while the rider is stationary or before assignment.

## 7. Payments

The webhook route has its own body parser that keeps the **raw bytes** (re-serialising JSON would break the HMAC). Verification: constant-time HMAC compare against every `v1`, then a ±300 s timestamp window. Processing inserts the event (PK = event id, UNIQUE signature) and applies the effect in one transaction, so a crash can't record the event without the effect or vice-versa. Exact replay (same signature) → 409; re-signed provider retry → 200 duplicate. Amount must match the order total.

## 8. AI support

Claude runs a manual tool-use loop (max 6 turns, low effort, server-side refusal fallback) over five read-only tools. Tool calls are bound to the authorised order id. The answer must be preceded by tool calls and must not contradict the DB status (regex guardrail over status assertions, negation-aware); otherwise a template answer built from the same tool outputs is returned. Without an API key, the rules engine is used end to end. Delay reasons for ops come from a deterministic classifier over `order_events` + timestamps + live rider state, so ops reporting never depends on model output.

## 9. Trade-offs

| Decision | Why | Cost / what I'd revisit |
|---|---|---|
| Postgres job queue (outbox + SKIP LOCKED) instead of Kafka/BullMQ | Atomic enqueue with the state change; one less moving part; exactly the throughput needed (single-digit jobs/s) | At ~1k jobs/s move to a broker (keep the outbox, relay it) |
| Event-driven worker (sleep until next `run_at`, in-process poke) | Zero idle DB queries → serverless Postgres can scale to zero; low latency when busy | Each instance pokes its own worker on enqueue, so jobs are always picked up by the instance that created them (every instance runs workers); `QUEUE_IDLE_POLL_MS` adds a safety poll if needed. Orders that find no rider for ~2.5 min are *parked* (no self-retry) and re-kicked by the sweeper only while live traffic flows, so a stranded order cannot keep the database awake |
| Sequential single offers (one rider at a time, 30 s) | Matches the brief, simple fairness, no wasted rider attention | Broadcast-to-N with first-accept-wins would cut assignment latency when many riders ignore offers |
| Counters on `riders` + CHECK constraint | O(1) capacity check under lock, enforced by the DB | Counters can drift if someone edits data by hand — the audit endpoint detects drift |
| Haversine × 1.3 ETA | No external routing dependency, deterministic, testable | Plug in OSRM/Google for road ETAs and learned prep times per restaurant |
| In-memory fallbacks for Redis | Runs/tests anywhere with only Postgres | Single process only (documented); production uses Redis |
| Lenient order body (aliases, defaults) | Clients integrate without friction | Strict schema mode for a public API |

## 10. Next

Broadcast offers to the top-k riders with first-accept-wins; reassign READY orders whose assigned rider went offline before pickup; learned prep-time and ETA models per restaurant/time of day; OSRM routing; multi-city sharding of the GEO keys; OpenTelemetry tracing and Prometheus metrics; outbox relay to Kafka for analytics.
