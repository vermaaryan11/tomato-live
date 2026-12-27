import crypto from 'node:crypto';
import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { txRetry } from '../../db.js';
import { AppError, conflict, notFound } from '../../lib/errors.js';
import { haversine, type LatLng } from '../../lib/geo.js';
import type { Principal } from '../../lib/auth.js';
import { logEvent, orderView, snapshotOf, type OrderRow } from '../orders/service.js';
import { surgeAt } from '../orders/pricing.js';

/*
 * DISPATCH — how double assignment is made impossible
 * ---------------------------------------------------
 * 1. Every dispatch/accept/expire/cancel transaction first takes the ORDER row lock (SELECT ... FOR UPDATE),
 *    then touches offers, then the rider row. One global lock order => no deadlocks, and all decisions about
 *    one order are serialised.
 * 2. Partial unique indexes: one PENDING offer per order, one ACCEPTED offer per order. Even a buggy code path
 *    cannot create a second live offer or a second assignment: the INSERT/UPDATE fails.
 * 3. Rider capacity is a counter pair with a CHECK constraint (active_orders + pending_offers <= capacity).
 *    Offering reserves a slot with a conditional UPDATE; parallel dispatchers targeting the same rider cannot
 *    both succeed past capacity.
 * 4. Offer expiry is decided by the database clock: accept is `UPDATE ... WHERE status='PENDING' AND expires_at > now()`.
 *    A late accept updates 0 rows and gets 409 OFFER_EXPIRED, even if the expiry job has not run yet.
 */

export interface Candidate { riderId: string; distanceM: number; batched: boolean; score: number }

const BATCH_PICKUP_RADIUS_M = 1500;   // second order's restaurant must be near the first one's
const BATCH_DROPOFF_RADIUS_M = 3000;  // and both customers roughly on the same route

async function loadOrder(ctx: AppContext, orderId: string): Promise<OrderRow | null> {
  const r = await ctx.pool.query<OrderRow>('SELECT * FROM orders WHERE id=$1', [orderId]);
  return r.rows[0] ?? null;
}

/** Rank online riders around the pickup. Free riders by distance; riders with spare capacity only if the order batches onto their route. */
export async function findCandidates(ctx: AppContext, o: OrderRow, radiusKm: number, surge: number): Promise<Candidate[]> {
  const pickup: LatLng = { lat: o.pickup_lat, lng: o.pickup_lng };
  const dropoff: LatLng = { lat: o.dropoff_lat, lng: o.dropoff_lng };
  const near = await ctx.loc.nearby(pickup, radiusKm, 40);
  if (!near.length) return [];
  const ids = near.map((n) => n.riderId);
  const cutoff = Date.now() - config.riderOfflineSec * 1000;
  const [seen, riders, excluded] = await Promise.all([
    ctx.loc.lastSeen(ids),
    ctx.pool.query<{ id: string; capacity: number; active_orders: number; pending_offers: number }>(
      'SELECT id, capacity, active_orders, pending_offers FROM riders WHERE id = ANY($1::uuid[])', [ids]),
    ctx.pool.query<{ rider_id: string }>(
      `SELECT DISTINCT rider_id FROM offers WHERE order_id=$1 AND
         (status='REJECTED' OR (status IN ('EXPIRED','CANCELLED') AND responded_at > now() - interval '90 seconds'))`, [o.id]),
  ]);
  const byId = new Map(riders.rows.map((r) => [r.id, r]));
  const skip = new Set(excluded.rows.map((r) => r.rider_id));
  const fresh = near.filter((n, i) => (seen[i] ?? 0) > cutoff && byId.has(n.riderId) && !skip.has(n.riderId));
  const withRoom = fresh.filter((n) => { const r = byId.get(n.riderId)!; return r.active_orders + r.pending_offers < r.capacity; });

  const busyIds = config.batchingEnabled
    ? withRoom.filter((n) => { const r = byId.get(n.riderId)!; return r.active_orders + r.pending_offers > 0; }).map((n) => n.riderId)
    : [];
  const compatible = new Set<string>();
  if (busyIds.length) {
    // current load of each busy rider: assigned orders + orders they hold a live offer for
    const load = await ctx.pool.query<{ rider_id: string; status: string; pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number }>(
      `SELECT rider_id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng FROM orders
         WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY','PICKED_UP')
       UNION ALL
       SELECT f.rider_id, o.status, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng
         FROM offers f JOIN orders o ON o.id=f.order_id WHERE f.rider_id = ANY($1::uuid[]) AND f.status='PENDING'`, [busyIds]);
    const grouped = new Map<string, typeof load.rows>();
    for (const row of load.rows) { if (!grouped.has(row.rider_id)) grouped.set(row.rider_id, []); grouped.get(row.rider_id)!.push(row); }
    for (const id of busyIds) {
      const rows = grouped.get(id) ?? [];
      const ok = rows.length > 0 && rows.every((x) =>
        x.status !== 'PICKED_UP' && // don't detour a rider who is already carrying food to a customer
        haversine({ lat: x.pickup_lat, lng: x.pickup_lng }, pickup) <= BATCH_PICKUP_RADIUS_M &&
        haversine({ lat: x.dropoff_lat, lng: x.dropoff_lng }, dropoff) <= BATCH_DROPOFF_RADIUS_M);
      if (ok) compatible.add(id);
    }
  }
  // Surge-aware: when riders are scarce, prefer stacking a compatible order on a rider already going that way,
  // keeping free riders for orders nobody else can serve.
  const batchWeight = surge >= 1.3 ? 0.5 : 0.85;
  const batchPenaltyM = surge >= 1.3 ? 0 : 400;
  const out: Candidate[] = [];
  for (const n of withRoom) {
    const r = byId.get(n.riderId)!;
    const busy = r.active_orders + r.pending_offers > 0;
    if (!busy) out.push({ riderId: n.riderId, distanceM: n.distanceM, batched: false, score: n.distanceM });
    else if (compatible.has(n.riderId)) out.push({ riderId: n.riderId, distanceM: n.distanceM, batched: true, score: n.distanceM * batchWeight + batchPenaltyM });
  }
  return out.sort((a, b) => a.score - b.score);
}

type OfferAttempt = { kind: 'offered'; offerId: string; expiresAt: Date } | { kind: 'rider_full' } | { kind: 'not_dispatchable' };

/** Atomically: lock order, verify still dispatchable, reserve a rider slot, create the offer, schedule its expiry. */
async function tryOffer(ctx: AppContext, orderId: string, c: Candidate, radiusKm: number): Promise<OfferAttempt> {
  return txRetry(ctx.pool, async (tx) => {
    const o = await tx.query<{ status: string; rider_id: string | null }>('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!o.rowCount || o.rows[0].status !== 'READY' || o.rows[0].rider_id) return { kind: 'not_dispatchable' } as const;
    const live = await tx.query("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId]);
    if (live.rowCount) return { kind: 'not_dispatchable' } as const;
    const reserved = await tx.query(
      'UPDATE riders SET pending_offers = pending_offers + 1 WHERE id=$1 AND active_orders + pending_offers < capacity RETURNING id', [c.riderId]);
    if (!reserved.rowCount) return { kind: 'rider_full' } as const;
    const offerId = crypto.randomUUID();
    const ins = await tx.query<{ expires_at: Date }>(
      `INSERT INTO offers (id, order_id, rider_id, status, distance_m, batched, expires_at)
       VALUES ($1,$2,$3,'PENDING',$4,$5, now() + make_interval(secs => $6)) RETURNING expires_at`,
      [offerId, orderId, c.riderId, c.distanceM, c.batched, config.offerTtlSec]);
    const expiresAt = ins.rows[0].expires_at;
    // expiry job scheduled on the DB clock, committed atomically with the offer
    await tx.query(`INSERT INTO jobs (kind, payload, run_at) VALUES ('offer_expire', $1, $2::timestamptz + interval '100 milliseconds')`,
      [JSON.stringify({ offerId }), expiresAt]);
    await logEvent(tx, orderId, 'OFFER_SENT', null, { offer_id: offerId, rider_id: c.riderId, distance_m: c.distanceM, batched: c.batched, radius_km: radiusKm });
    return { kind: 'offered', offerId, expiresAt } as const;
  });
}

/** Queue job handler: find the best rider and send them an offer. Re-enqueues itself with backoff if nobody is available. */
export async function dispatchOrder(ctx: AppContext, orderId: string): Promise<string> {
  const o = await loadOrder(ctx, orderId);
  if (!o || o.status !== 'READY' || o.rider_id) return 'noop';
  const live = await ctx.pool.query("SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId]);
  if (live.rowCount) return 'noop'; // the live offer's expiry will trigger the next round

  const surge = await surgeAt(ctx, { lat: o.pickup_lat, lng: o.pickup_lng }).catch(() => ({ multiplier: 1, demand: 0, supply: 0 }));
  // Nearest-first: search the smallest ring, widen immediately (same job) if it is empty.
  const radii = config.dispatchRadiiKm;
  let step = surge.multiplier >= 1.3 ? Math.min(1, radii.length - 1) : 0; // surge widens the net sooner
  let radiusKm = radii[step];
  let candidates = await findCandidates(ctx, o, radiusKm, surge.multiplier);
  while (!candidates.length && step < radii.length - 1) {
    radiusKm = radii[++step];
    candidates = await findCandidates(ctx, o, radiusKm, surge.multiplier);
  }

  for (const c of candidates.slice(0, 8)) {
    const res = await tryOffer(ctx, orderId, c, radiusKm);
    if (res.kind === 'not_dispatchable') return 'noop';
    if (res.kind === 'rider_full') continue;
    ctx.queue.poke(); // a new offer_expire job exists: let the worker re-evaluate its sleep deadline
    ctx.bus.publish(`rider:${c.riderId}`, {
      type: 'offer', offer_id: res.offerId, order_id: orderId, expires_at: res.expiresAt.toISOString(),
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng }, distance_m: c.distanceM, batched: c.batched,
    });
    ctx.bus.publish(`order:${orderId}`, { type: 'dispatch', order_id: orderId, state: 'offered', distance_m: c.distanceM, at: new Date().toISOString() });
    ctx.bus.publish('ops', { type: 'offer', order_id: orderId, rider_id: c.riderId, batched: c.batched });
    return 'offered';
  }

  // nobody available: widen radius next time and retry with backoff (1s, 2s, 4s, then every 5s)
  const upd = await ctx.pool.query<{ dispatch_attempts: number }>(
    "UPDATE orders SET dispatch_attempts = dispatch_attempts + 1 WHERE id=$1 AND status='READY' AND rider_id IS NULL RETURNING dispatch_attempts", [orderId]);
  if (!upd.rowCount) return 'noop';
  const n = upd.rows[0].dispatch_attempts;
  if (n === 1 || n % 10 === 0) {
    await logEvent(ctx.pool, orderId, 'NO_RIDER_AVAILABLE', null, { radius_km: radiusKm, attempt: n, online_nearby: candidates.length, surge: surge.multiplier });
  }
  if (n >= PARK_AFTER_ATTEMPTS) {
    // ~2.5 min without a rider: stop self-retrying. The sweeper re-kicks parked orders every few seconds
    // while the system has live traffic (riders pinging, orders flowing), and leaves Postgres idle otherwise.
    if (n === PARK_AFTER_ATTEMPTS) await logEvent(ctx.pool, orderId, 'DISPATCH_PARKED', null, { attempts: n, radius_km: radiusKm });
    return 'parked';
  }
  await ctx.queue.enqueue(ctx.pool, 'dispatch', { orderId }, { dedupeKey: `dispatch:${orderId}`, delayMs: Math.min(1000 * 2 ** Math.min(n - 1, 3), 5000) });
  return 'retry';
}

/** Expire a PENDING offer (timeout, rider offline) and move the order to the next rider. */
export async function expireOffer(ctx: AppContext, offerId: string, reason: 'timeout' | 'rider_offline' = 'timeout'): Promise<'expired' | 'not_yet' | 'noop'> {
  const off = await ctx.pool.query<{ order_id: string }>('SELECT order_id FROM offers WHERE id=$1', [offerId]);
  if (!off.rowCount) return 'noop';
  const orderId = off.rows[0].order_id;
  const res = await txRetry(ctx.pool, async (tx) => {
    await tx.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const u = await tx.query<{ rider_id: string }>(
      `UPDATE offers SET status='EXPIRED', responded_at=now()
       WHERE id=$1 AND status='PENDING' AND ($2::boolean OR expires_at <= now()) RETURNING rider_id`,
      [offerId, reason === 'rider_offline']);
    if (!u.rowCount) {
      const still = await tx.query<{ expires_at: Date }>("SELECT expires_at FROM offers WHERE id=$1 AND status='PENDING'", [offerId]);
      if (still.rowCount) {
        await tx.query(`INSERT INTO jobs (kind, payload, run_at) VALUES ('offer_expire', $1, $2::timestamptz + interval '100 milliseconds')`, [JSON.stringify({ offerId }), still.rows[0].expires_at]);
        return { kind: 'not_yet' as const };
      }
      return { kind: 'noop' as const };
    }
    const riderId = u.rows[0].rider_id;
    await tx.query('UPDATE riders SET pending_offers = pending_offers - 1 WHERE id=$1', [riderId]);
    await logEvent(tx, orderId, 'OFFER_EXPIRED', null, { offer_id: offerId, rider_id: riderId, reason });
    await ctx.queue.enqueue(tx, 'dispatch', { orderId }, { dedupeKey: `dispatch:${orderId}` });
    return { kind: 'expired' as const, riderId };
  });
  if (res.kind === 'expired') {
    ctx.bus.publish(`rider:${res.riderId}`, { type: 'offer_expired', offer_id: offerId, order_id: orderId });
    ctx.bus.publish(`order:${orderId}`, { type: 'dispatch', order_id: orderId, state: 'reassigning', reason, at: new Date().toISOString() });
  }
  return res.kind;
}

async function offerForRider(ctx: AppContext, riderId: string, offerId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(offerId)) throw notFound('Offer');
  const r = await ctx.pool.query<{ id: string; order_id: string; rider_id: string; status: string; expires_at: Date }>(
    'SELECT id, order_id, rider_id, status, expires_at FROM offers WHERE id=$1', [offerId]);
  if (!r.rowCount || r.rows[0].rider_id !== riderId) throw notFound('Offer');
  return r.rows[0];
}

/**
 * Rider accepts an offer. Exactly-once: the conditional UPDATE on the offer is the arbiter.
 *  - accepted in time           -> 200, order.rider_id set, capacity moves from reserved to active
 *  - accepted again (same rider) -> 200, idempotent (already_accepted: true)
 *  - accepted after 30s          -> 409 OFFER_EXPIRED; the order has been / is being re-offered
 *  - order cancelled meanwhile   -> 409 OFFER_NO_LONGER_AVAILABLE
 */
export async function acceptOffer(ctx: AppContext, who: Principal, riderId: string, offerId: string) {
  const offer = await offerForRider(ctx, riderId, offerId);
  const orderId = offer.order_id;
  const res = await txRetry(ctx.pool, async (tx) => {
    await tx.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const won = await tx.query(
      `UPDATE offers SET status='ACCEPTED', responded_at=now() WHERE id=$1 AND rider_id=$2 AND status='PENDING' AND expires_at > now() RETURNING id`,
      [offerId, riderId]);
    if (!won.rowCount) {
      const cur = await tx.query<{ status: string; expired_now: boolean }>(
        'SELECT status, (expires_at <= now()) AS expired_now FROM offers WHERE id=$1', [offerId]);
      const s = cur.rows[0];
      if (s.status === 'ACCEPTED') return { kind: 'already' as const };
      if (s.status === 'PENDING' && s.expired_now) {
        // late accept racing the expiry job: expire it right here (same lock), re-dispatch, then refuse
        await tx.query("UPDATE offers SET status='EXPIRED', responded_at=now() WHERE id=$1", [offerId]);
        await tx.query('UPDATE riders SET pending_offers = pending_offers - 1 WHERE id=$1', [riderId]);
        await logEvent(tx, orderId, 'OFFER_EXPIRED', null, { offer_id: offerId, rider_id: riderId, reason: 'late_accept' });
        await ctx.queue.enqueue(tx, 'dispatch', { orderId }, { dedupeKey: `dispatch:${orderId}` });
        return { kind: 'expired' as const };
      }
      if (s.status === 'EXPIRED') return { kind: 'expired' as const };
      return { kind: 'gone' as const, status: s.status };
    }
    await tx.query('UPDATE riders SET pending_offers = pending_offers - 1, active_orders = active_orders + 1 WHERE id=$1', [riderId]);
    const upd = await tx.query<OrderRow>(
      `UPDATE orders SET rider_id=$2, assigned_at=now(), updated_at=now() WHERE id=$1 AND rider_id IS NULL AND status='READY' RETURNING *`,
      [orderId, riderId]);
    if (!upd.rowCount) throw conflict('ORDER_NO_LONGER_AVAILABLE', 'Order is no longer awaiting a rider'); // rolls back everything
    await logEvent(tx, orderId, 'RIDER_ASSIGNED', who, { offer_id: offerId, rider_id: riderId });
    return { kind: 'accepted' as const, order: upd.rows[0] };
  });

  if (res.kind === 'expired') throw new AppError(409, 'OFFER_EXPIRED', `Offer expired: it must be accepted within ${config.offerTtlSec}s. The order has been offered to the next rider.`);
  if (res.kind === 'gone') throw new AppError(409, 'OFFER_NO_LONGER_AVAILABLE', `Offer is ${res.status.toLowerCase()}`, { offer_status: res.status });
  const order = res.kind === 'accepted' ? res.order : (await ctx.pool.query<OrderRow>('SELECT * FROM orders WHERE id=$1', [orderId])).rows[0];
  if (res.kind === 'accepted') {
    await ctx.loc.addOrder(riderId, orderId).catch(() => {});
    await ctx.snaps.put(snapshotOf(order)).catch(() => {});
    const view = await orderView(ctx, order);
    ctx.bus.publish(`order:${orderId}`, { type: 'assigned', order_id: orderId, status: order.status, rider: view.rider, eta: view.eta, at: new Date().toISOString() });
    ctx.bus.publish('ops', { type: 'assigned', order_id: orderId, rider_id: riderId });
  }
  return { offer_id: offerId, order_id: orderId, status: 'ACCEPTED', already_accepted: res.kind === 'already', order };
}

export async function rejectOffer(ctx: AppContext, who: Principal, riderId: string, offerId: string) {
  const offer = await offerForRider(ctx, riderId, offerId);
  const orderId = offer.order_id;
  const ok = await txRetry(ctx.pool, async (tx) => {
    await tx.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    const u = await tx.query("UPDATE offers SET status='REJECTED', responded_at=now() WHERE id=$1 AND status='PENDING' RETURNING id", [offerId]);
    if (!u.rowCount) return false;
    await tx.query('UPDATE riders SET pending_offers = pending_offers - 1 WHERE id=$1', [riderId]);
    await logEvent(tx, orderId, 'OFFER_REJECTED', who, { offer_id: offerId, rider_id: riderId });
    await ctx.queue.enqueue(tx, 'dispatch', { orderId }, { dedupeKey: `dispatch:${orderId}` });
    return true;
  });
  if (!ok) throw new AppError(409, 'OFFER_NOT_PENDING', 'Offer is no longer pending');
  return { offer_id: offerId, order_id: orderId, status: 'REJECTED' };
}

export async function listOffers(ctx: AppContext, riderId: string) {
  const r = await ctx.pool.query(
    `SELECT f.id, f.order_id, f.status, f.distance_m, f.batched, f.created_at, f.expires_at,
            GREATEST(0, EXTRACT(EPOCH FROM (f.expires_at - now())) * 1000)::int AS expires_in_ms,
            o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total, o.restaurant_id
       FROM offers f JOIN orders o ON o.id = f.order_id
      WHERE f.rider_id=$1 AND f.status='PENDING' AND f.expires_at > now()
      ORDER BY f.created_at`, [riderId]);
  return r.rows.map((x) => ({
    offer_id: x.id, order_id: x.order_id, status: x.status, expires_at: new Date(x.expires_at).toISOString(), expires_in_ms: x.expires_in_ms,
    distance_m: x.distance_m, batched: x.batched, restaurant_id: x.restaurant_id, order_total: x.total,
    pickup: { lat: x.pickup_lat, lng: x.pickup_lng }, dropoff: { lat: x.dropoff_lat, lng: x.dropoff_lng },
  }));
}

/** Periodic safety net (every few seconds, idempotent, safe on many instances). */
export async function sweep(ctx: AppContext) {
  // 1. riders silent for 60s go offline: drop from the GEO index, pull back their live offers
  const gone = await ctx.loc.sweepOffline(Date.now() - config.riderOfflineSec * 1000);
  // Idle system (no API writes / jobs for 10 min, nobody going offline): skip the Postgres sweeps entirely.
  if (!gone.length && Date.now() - Math.max(ctx.queue.lastActivity, lastWrite) > 10 * 60_000) return;
  if (gone.length) {
    for (const id of gone) ctx.bus.publish('ops', { type: 'rider_offline', rider_id: id });
    const offs = await ctx.pool.query<{ id: string }>("SELECT id FROM offers WHERE rider_id = ANY($1::uuid[]) AND status='PENDING'", [gone]);
    for (const f of offs.rows) await expireOffer(ctx, f.id, 'rider_offline');
    const stranded = await ctx.pool.query<{ id: string; rider_id: string }>(
      "SELECT id, rider_id FROM orders WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY','PICKED_UP')", [gone]);
    for (const o of stranded.rows) await logEvent(ctx.pool, o.id, 'RIDER_WENT_OFFLINE', null, { rider_id: o.rider_id });
  }
  // 2. overdue offers whose expiry job is late (e.g. after a crash)
  const overdue = await ctx.pool.query<{ id: string }>("SELECT id FROM offers WHERE status='PENDING' AND expires_at < now() - interval '2 seconds' LIMIT 200");
  for (const f of overdue.rows) await expireOffer(ctx, f.id, 'timeout');
  // 3. READY orders with no rider, no live offer and no queued dispatch job. Parked orders (retried out)
  //    are included only while real API traffic is flowing, at most every PARKED_KICK_MS.
  const now = Date.now();
  const kickParked = now - lastWrite < 60_000 && now - lastParkedKick >= PARKED_KICK_MS;
  if (kickParked) lastParkedKick = now;
  const lost = await ctx.pool.query<{ id: string }>(
    `SELECT o.id FROM orders o
      WHERE o.status='READY' AND o.rider_id IS NULL
        AND (o.dispatch_attempts < $1 OR $2::boolean)
        AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=o.id AND f.status='PENDING')
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind='dispatch' AND j.payload->>'orderId' = o.id::text AND NOT j.dead)
      LIMIT 200`, [PARK_AFTER_ATTEMPTS, kickParked]);
  for (const o of lost.rows) await ctx.queue.enqueue(ctx.pool, 'dispatch', { orderId: o.id }, { dedupeKey: `dispatch:${o.id}` });
}

/** After this many empty dispatch rounds (1s, 2s, 4s, then every 5s: ~2.5 min) an order stops self-retrying. */
export const PARK_AFTER_ATTEMPTS = 30;
const PARKED_KICK_MS = 10_000;
let lastParkedKick = 0;
let lastWrite = Date.now();
/** Called on every mutating API request (see app.ts) so sweeps run while the system is in use. */
export function markActivity() { lastWrite = Date.now(); }

export function registerDispatchJobs(ctx: AppContext) {
  ctx.queue.register('dispatch', async (job) => { await dispatchOrder(ctx, job.payload.orderId); });
  ctx.queue.register('offer_expire', async (job) => { await expireOffer(ctx, job.payload.offerId, 'timeout'); });
}
