import crypto from 'node:crypto';
import type { AppContext } from '../../context.js';
import { txRetry, withTx, type Queryable, type Tx } from '../../db.js';
import { badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import type { Principal } from '../../lib/auth.js';
import { isValidLatLng, round2, type LatLng } from '../../lib/geo.js';
import { assertTransition, type OrderStatus } from './stateMachine.js';
import { deliveryFee, promisedAt, surgeAt } from './pricing.js';
import { computeEta } from '../tracking/eta.js';
import type { OrderSnapshot } from '../../lib/snapshots.js';

export interface OrderRow {
  id: string; customer_id: string; restaurant_id: string; rider_id: string | null;
  status: OrderStatus; payment_status: string; items: any[];
  subtotal: number; delivery_fee: number; surge_multiplier: number; total: number; currency: string;
  pickup_lat: number; pickup_lng: number; dropoff_lat: number; dropoff_lng: number; notes: string | null;
  idempotency_key: string; request_hash: string; dispatch_attempts: number; promised_at: Date; cancel_reason: string | null;
  created_at: Date; updated_at: Date; paid_at: Date | null; accepted_at: Date | null; ready_at: Date | null;
  assigned_at: Date | null; picked_up_at: Date | null; delivered_at: Date | null; cancelled_at: Date | null;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function serializeOrder(o: OrderRow) {
  return {
    id: o.id,
    status: o.status,
    total: o.total,
    subtotal: o.subtotal,
    delivery_fee: o.delivery_fee,
    surge_multiplier: o.surge_multiplier,
    currency: o.currency,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    notes: o.notes,
    promised_at: iso(o.promised_at),
    cancel_reason: o.cancel_reason,
    timestamps: {
      created_at: iso(o.created_at), paid_at: iso(o.paid_at), accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at),
      assigned_at: iso(o.assigned_at), picked_up_at: iso(o.picked_up_at), delivered_at: iso(o.delivered_at), cancelled_at: iso(o.cancelled_at),
    },
    created_at: iso(o.created_at),
    updated_at: iso(o.updated_at),
  };
}

export function snapshotOf(o: OrderRow): OrderSnapshot {
  return {
    id: o.id, status: o.status, rider_id: o.rider_id,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng },
    created_at: iso(o.created_at)!, accepted_at: iso(o.accepted_at), ready_at: iso(o.ready_at), promised_at: iso(o.promised_at)!,
  };
}

export async function logEvent(db: Queryable, orderId: string, type: string, actor: Principal | null, data: Record<string, unknown> = {}) {
  await db.query('INSERT INTO order_events (order_id, type, actor_role, actor_id, data) VALUES ($1,$2,$3,$4,$5)', [
    orderId, type, actor?.role ?? 'system', actor?.id ?? null, JSON.stringify(data),
  ]);
}

/** Lenient input normalisation: accepts common aliases so different clients "just work", then validates strictly. */
function pickLatLng(...cands: any[]): LatLng | null {
  for (const c of cands) {
    if (!c || typeof c !== 'object') continue;
    const lat = Number(c.lat ?? c.latitude);
    const lng = Number(c.lng ?? c.lon ?? c.long ?? c.longitude);
    if (c.lat !== undefined || c.latitude !== undefined) {
      const p = { lat, lng };
      if (!isValidLatLng(p)) throw badRequest('VALIDATION_ERROR', 'Invalid coordinates', { received: c });
      return p;
    }
  }
  return null;
}

function normaliseItems(body: any): { items: any[]; subtotal: number } {
  const raw = body.items;
  if (raw === undefined || raw === null) {
    const amt = Number(body.amount ?? body.subtotal ?? body.total);
    if (Number.isFinite(amt) && amt > 0) return { items: [{ name: 'Order', qty: 1, price: round2(amt) }], subtotal: round2(amt) };
    throw badRequest('VALIDATION_ERROR', 'items is required (non-empty array of {name, qty, price})', { field: 'items' });
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) {
    throw badRequest('VALIDATION_ERROR', 'items must be a non-empty array (max 50)', { field: 'items' });
  }
  const items = raw.map((it: any, i: number) => {
    if (!it || typeof it !== 'object') throw badRequest('VALIDATION_ERROR', `items[${i}] must be an object`, { field: `items[${i}]` });
    const name = String(it.name ?? it.title ?? it.item_id ?? it.menu_item_id ?? it.id ?? `item-${i + 1}`).slice(0, 120);
    const qty = Number(it.qty ?? it.quantity ?? 1);
    const price = Number(it.price ?? it.unit_price ?? it.amount ?? 199); // mock menu price when the client sends only an id
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) throw badRequest('VALIDATION_ERROR', `items[${i}].qty must be an integer 1..100`, { field: `items[${i}].qty` });
    if (!Number.isFinite(price) || price < 0 || price > 100000) throw badRequest('VALIDATION_ERROR', `items[${i}].price must be a number 0..100000`, { field: `items[${i}].price` });
    return { name, qty, price: round2(price) };
  });
  return { items, subtotal: round2(items.reduce((s, it) => s + it.qty * it.price, 0)) };
}

function canonicalHash(body: unknown): string {
  const stable = (v: any): any =>
    Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
  return crypto.createHash('sha256').update(JSON.stringify(stable(body ?? {}))).digest('hex');
}

/**
 * Idempotent create. One order per (customer, Idempotency-Key), enforced by a UNIQUE constraint,
 * so concurrent duplicates race safely: exactly one INSERT wins, the others read the winner.
 * Same key + different body => 422 IDEMPOTENCY_KEY_REUSED.
 */
export async function createOrder(ctx: AppContext, who: Principal, idemKey: string | undefined, body: any): Promise<{ order: OrderRow; replayed: boolean }> {
  if (!idemKey || !idemKey.trim()) throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required');
  if (idemKey.length > 255) throw badRequest('VALIDATION_ERROR', 'Idempotency-Key too long (max 255)');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('VALIDATION_ERROR', 'JSON object body required');

  const customerId = who.role === 'admin' ? String(body.customer_id ?? '') : who.id;
  if (who.role !== 'customer' && who.role !== 'admin') throw forbidden('Only customers can place orders');
  const hash = canonicalHash(body);

  // fast path for replays (no pricing work)
  const existing = await ctx.pool.query<OrderRow>('SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [customerId, idemKey]);
  if (existing.rowCount) return replay(existing.rows[0], hash);

  const restaurantId = String(body.restaurant_id ?? body.restaurantId ?? body.restaurant?.id ?? '');
  if (!restaurantId) throw badRequest('VALIDATION_ERROR', 'restaurant_id is required', { field: 'restaurant_id' });
  if (!/^[0-9a-f-]{36}$/i.test(restaurantId)) throw badRequest('VALIDATION_ERROR', 'restaurant_id must be a UUID', { field: 'restaurant_id' });
  const [rest, cust] = await Promise.all([
    ctx.pool.query("SELECT id, lat, lng FROM users WHERE id=$1 AND role='restaurant'", [restaurantId]),
    ctx.pool.query("SELECT id, lat, lng FROM users WHERE id=$1 AND role='customer'", [customerId]),
  ]);
  if (!rest.rowCount) throw notFound('Restaurant');
  if (!cust.rowCount) throw unprocessable('CUSTOMER_NOT_FOUND', 'customer_id does not refer to a customer');
  const r = rest.rows[0];
  const c = cust.rows[0];
  const pickup: LatLng = { lat: r.lat, lng: r.lng };
  const dropoff =
    pickLatLng(body.dropoff, body.delivery_location, body.delivery_address, body.delivery, body.drop, body.address, body.customer_location, body.location, { lat: body.dropoff_lat ?? body.lat, lng: body.dropoff_lng ?? body.lng }) ??
    (c.lat != null ? { lat: c.lat, lng: c.lng } : null);
  if (!dropoff) throw badRequest('VALIDATION_ERROR', 'dropoff {lat,lng} is required', { field: 'dropoff' });

  const { items, subtotal } = normaliseItems(body);
  const surge = await surgeAt(ctx, pickup);
  const fee = deliveryFee(pickup, dropoff, surge.multiplier);
  const total = round2(subtotal + fee);
  const id = crypto.randomUUID();
  const notes = body.notes != null ? String(body.notes).slice(0, 500) : null;

  return withTx(ctx.pool, async (tx) => {
    const ins = await tx.query<OrderRow>(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, items, subtotal, delivery_fee, surge_multiplier, total,
         pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, notes, idempotency_key, request_hash, promised_at)
       VALUES ($1,$2,$3,'PLACED',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT ON CONSTRAINT orders_idempotency DO NOTHING
       RETURNING *`,
      [id, customerId, restaurantId, JSON.stringify(items), subtotal, fee, surge.multiplier, total,
        pickup.lat, pickup.lng, dropoff.lat, dropoff.lng, notes, idemKey, hash, promisedAt(pickup, dropoff)],
    );
    if (!ins.rowCount) {
      const winner = await tx.query<OrderRow>('SELECT * FROM orders WHERE customer_id=$1 AND idempotency_key=$2', [customerId, idemKey]);
      return replay(winner.rows[0], hash);
    }
    await logEvent(tx, id, 'ORDER_PLACED', who, { total, surge: surge.multiplier, demand: surge.demand, supply: surge.supply });
    return { order: ins.rows[0], replayed: false };
  });
}

function replay(o: OrderRow, hash: string) {
  if (o.request_hash !== hash) {
    throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body', { order_id: o.id });
  }
  return { order: o, replayed: true };
}

export async function getOrderRow(db: Queryable, id: string): Promise<OrderRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Order');
  const r = await db.query<OrderRow>('SELECT * FROM orders WHERE id=$1', [id]);
  if (!r.rowCount) throw notFound('Order');
  return r.rows[0];
}

/** Who may read an order: its customer, its restaurant, its rider (or a rider holding an offer for it), admins. */
export async function assertCanView(ctx: AppContext, who: Principal, o: OrderRow) {
  if (who.role === 'admin') return;
  if (who.role === 'customer' && who.id === o.customer_id) return;
  if (who.role === 'restaurant' && who.id === o.restaurant_id) return;
  if (who.role === 'rider') {
    if (o.rider_id === who.id) return;
    const off = await ctx.pool.query('SELECT 1 FROM offers WHERE order_id=$1 AND rider_id=$2 LIMIT 1', [o.id, who.id]);
    if (off.rowCount) return;
  }
  throw forbidden('You do not have access to this order');
}

export async function orderView(ctx: AppContext, o: OrderRow) {
  const rider = o.rider_id ? await ctx.loc.get(o.rider_id) : null;
  const eta = computeEta(
    { status: o.status, rider_id: o.rider_id, pickup: { lat: o.pickup_lat, lng: o.pickup_lng }, dropoff: { lat: o.dropoff_lat, lng: o.dropoff_lng }, created_at: o.created_at, accepted_at: o.accepted_at, promised_at: o.promised_at },
    rider,
  );
  return {
    ...serializeOrder(o),
    rider: o.rider_id ? { id: o.rider_id, location: rider ? { lat: rider.lat, lng: rider.lng, heading: rider.heading, speed_mps: rider.speedMps, updated_at: new Date(rider.ts).toISOString() } : null } : null,
    eta,
  };
}

const STATUS_TS: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at',
};

/**
 * State transition. Row-locks the order (SELECT ... FOR UPDATE) so concurrent transitions serialise,
 * validates against the state machine, applies side effects in the SAME transaction:
 *  - READY      -> enqueue dispatch job (outbox: can't lose it, can't run before commit)
 *  - DELIVERED  -> release rider capacity
 *  - CANCELLED  -> cancel live offers (release reservations), release assigned rider, mark refund
 */
export async function transitionOrder(ctx: AppContext, who: Principal, orderId: string, toRaw: OrderStatus, reason?: string): Promise<OrderRow> {
  const to = toRaw;
  const result = await txRetry(ctx.pool, async (tx) => {
    const cur = await tx.query<OrderRow>('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!cur.rowCount) throw notFound('Order');
    const o = cur.rows[0];
    assertTransition(o, to, who);
    const tsCol = STATUS_TS[to]!;
    const extra: string[] = [];
    if (to === 'CANCELLED') {
      extra.push(`cancel_reason = $3`);
      if (o.payment_status === 'PAID') extra.push(`payment_status = 'REFUNDED'`);
    }
    const upd = await tx.query<OrderRow>(
      `UPDATE orders SET status=$2, ${tsCol}=now(), updated_at=now() ${extra.length ? ',' + extra.join(',') : ''} WHERE id=$1 RETURNING *`,
      to === 'CANCELLED' ? [orderId, to, reason ?? `cancelled by ${who.role}`] : [orderId, to],
    );
    const n = upd.rows[0];
    await logEvent(tx, orderId, 'STATUS_CHANGED', who, { from: o.status, to, reason: reason ?? null });

    let releasedRider: string | null = null;
    const cancelledOfferRiders: string[] = [];
    if (to === 'READY') {
      await ctx.queue.enqueue(tx, 'dispatch', { orderId }, { dedupeKey: `dispatch:${orderId}` });
    }
    if (to === 'DELIVERED' && o.rider_id) {
      await tx.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id=$1', [o.rider_id]);
      releasedRider = o.rider_id;
    }
    if (to === 'CANCELLED') {
      const offs = await tx.query<{ rider_id: string }>(
        `UPDATE offers SET status='CANCELLED', responded_at=now() WHERE order_id=$1 AND status='PENDING' RETURNING rider_id`, [orderId]);
      for (const r of offs.rows) {
        await tx.query('UPDATE riders SET pending_offers = pending_offers - 1 WHERE id=$1', [r.rider_id]);
        cancelledOfferRiders.push(r.rider_id);
      }
      if (o.rider_id) {
        await tx.query('UPDATE riders SET active_orders = active_orders - 1 WHERE id=$1', [o.rider_id]);
        releasedRider = o.rider_id;
      }
    }
    return { order: n, prev: o.status, releasedRider, cancelledOfferRiders };
  });
  await afterTransition(ctx, result);
  return result.order;
}

async function afterTransition(ctx: AppContext, r: { order: OrderRow; prev: string; releasedRider: string | null; cancelledOfferRiders: string[] }) {
  const o = r.order;
  if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
    await ctx.snaps.del(o.id).catch(() => {});
    if (r.releasedRider) await ctx.loc.removeOrder(r.releasedRider, o.id).catch(() => {});
  } else {
    await ctx.snaps.put(snapshotOf(o)).catch(() => {});
  }
  const view = await orderView(ctx, o);
  ctx.bus.publish(`order:${o.id}`, { type: 'status', order_id: o.id, status: o.status, previous_status: r.prev, at: new Date().toISOString(), eta: view.eta });
  ctx.bus.publish('ops', { type: 'order', order_id: o.id, status: o.status, rider_id: o.rider_id, pickup: view.pickup, dropoff: view.dropoff });
  for (const rid of r.cancelledOfferRiders) ctx.bus.publish(`rider:${rid}`, { type: 'offer_cancelled', order_id: o.id });
}

export type { Tx };
