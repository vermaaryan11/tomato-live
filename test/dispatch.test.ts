import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { setup, near } from './helpers.js';

const { createActors } = await import('../src/modules/eval/routes.js');
const { dispatchOrder, acceptOffer, expireOffer, sweep } = await import('../src/modules/dispatch/dispatcher.js');
const { auditInvariants } = await import('../src/modules/admin/routes.js');
const { sign } = await import('../src/modules/payments/signature.js');
const { randomNear } = await import('../src/lib/geo.js');

let ctx: Awaited<ReturnType<typeof setup>>['ctx'];
let app: Awaited<ReturnType<typeof setup>>['app'];
before(async () => ({ ctx, app } = await setup()));
after(async () => { await ctx.queue.stop(); await app.close(); await ctx.pool.end(); });
beforeEach(async () => {
  await ctx.queue.stop();
  await ctx.pool.query('TRUNCATE order_events, offers, payment_events, jobs, orders, riders, users CASCADE');
  for (const r of await ctx.loc.onlineAll()) await ctx.loc.sweepOffline(Date.now() + 1e9);
});

/** Fixture: n orders already READY + PAID (bypasses the HTTP flow to set up races fast). */
async function readyOrders(n: number, restaurantId: string, customerId: string): Promise<string[]> {
  const ids: string[] = [];
  const r = await ctx.pool.query('SELECT lat, lng FROM users WHERE id=$1', [restaurantId]);
  for (let i = 0; i < n; i++) {
    const id = crypto.randomUUID(); ids.push(id);
    const d = randomNear(near, 2500);
    await ctx.pool.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, items, subtotal, delivery_fee, total, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, idempotency_key, request_hash, promised_at, ready_at, accepted_at, paid_at)
       VALUES ($1,$2,$3,'READY','PAID','[]',100,30,130,$4,$5,$6,$7,$8,'h', now() + interval '40 minutes', now(), now(), now())`,
      [id, customerId, restaurantId, r.rows[0].lat, r.rows[0].lng, d.lat, d.lng, id]);
  }
  return ids;
}
const pendingOffers = async (orderId: string) => (await ctx.pool.query("SELECT * FROM offers WHERE order_id=$1 AND status='PENDING'", [orderId])).rows;

test('idempotent order creation under 25 concurrent duplicates -> exactly one order', async () => {
  const a = await createActors(ctx, { riders: 0, restaurants: 1, customers: 1, near });
  const key = crypto.randomUUID();
  const payload = { restaurant_id: a.restaurants[0].id, items: [{ name: 'Idli', qty: 3, price: 40 }] };
  const res = await Promise.all(Array.from({ length: 25 }, () => app.inject({ method: 'POST', url: '/api/orders', payload, headers: { authorization: `Bearer ${a.customers[0].token}`, 'idempotency-key': key } })));
  const ids = new Set(res.map((r) => r.json().id));
  assert.equal(ids.size, 1, 'all responses carry the same order id');
  assert.equal(res.filter((r) => r.statusCode === 201).length, 1, 'exactly one 201');
  assert.ok(res.every((r) => r.statusCode === 201 || r.statusCode === 200));
  const n = await ctx.pool.query('SELECT count(*)::int AS n FROM orders');
  assert.equal(n.rows[0].n, 1);
});

test('20 parallel dispatchers for one order create exactly one live offer', async () => {
  const a = await createActors(ctx, { riders: 10, restaurants: 1, customers: 1, near });
  const [orderId] = await readyOrders(1, a.restaurants[0].id, a.customers[0].id);
  await Promise.all(Array.from({ length: 20 }, () => dispatchOrder(ctx, orderId)));
  assert.equal((await pendingOffers(orderId)).length, 1);
  const load = await ctx.pool.query('SELECT sum(pending_offers)::int AS p FROM riders');
  assert.equal(load.rows[0].p, 1, 'exactly one rider slot reserved');
});

test('rider capacity is never exceeded by parallel dispatch (capacity 1, 12 orders, 1 rider)', async () => {
  const a = await createActors(ctx, { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
  const orders = await readyOrders(12, a.restaurants[0].id, a.customers[0].id);
  await Promise.all(orders.flatMap((o) => [dispatchOrder(ctx, o), dispatchOrder(ctx, o)]));
  const r = await ctx.pool.query('SELECT active_orders, pending_offers, capacity FROM riders');
  assert.equal(r.rows[0].active_orders + r.rows[0].pending_offers, 1);
  const offers = await ctx.pool.query("SELECT count(*)::int AS n FROM offers WHERE status='PENDING'");
  assert.equal(offers.rows[0].n, 1);
});

test('concurrent accepts of the same offer: one assignment, the rest idempotent', async () => {
  const a = await createActors(ctx, { riders: 1, restaurants: 1, customers: 1, near });
  const [orderId] = await readyOrders(1, a.restaurants[0].id, a.customers[0].id);
  await dispatchOrder(ctx, orderId);
  const [offer] = await pendingOffers(orderId);
  const rider = { id: a.riders[0].id, role: 'rider' as const };
  const res = await Promise.allSettled(Array.from({ length: 15 }, () => acceptOffer(ctx, rider, rider.id, offer.id)));
  assert.ok(res.every((r) => r.status === 'fulfilled'));
  const fresh = res.filter((r) => r.status === 'fulfilled' && !r.value.already_accepted);
  assert.equal(fresh.length, 1, 'exactly one non-idempotent acceptance');
  const rr = await ctx.pool.query('SELECT active_orders, pending_offers FROM riders WHERE id=$1', [rider.id]);
  assert.deepEqual(rr.rows[0], { active_orders: 1, pending_offers: 0 });
});

test('accept after the 30s window -> 409 OFFER_EXPIRED and the order moves to the next rider', async () => {
  const a = await createActors(ctx, { riders: 3, restaurants: 1, customers: 1, near });
  const [orderId] = await readyOrders(1, a.restaurants[0].id, a.customers[0].id);
  await dispatchOrder(ctx, orderId);
  const [offer] = await pendingOffers(orderId);
  await ctx.pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id=$1", [offer.id]); // time travel
  const late = await app.inject({ method: 'POST', url: `/api/riders/${offer.rider_id}/offers/${offer.id}/accept`, headers: { authorization: `Bearer ${a.riders.find((r) => r.id === offer.rider_id)!.token}` } });
  assert.equal(late.statusCode, 409);
  assert.equal(late.json().error.code, 'OFFER_EXPIRED');
  const o = await ctx.pool.query('SELECT rider_id FROM orders WHERE id=$1', [orderId]);
  assert.equal(o.rows[0].rider_id, null, 'late rider was not assigned');
  // the re-dispatch job was enqueued atomically with the expiry; run it
  await dispatchOrder(ctx, orderId);
  const [next] = await pendingOffers(orderId);
  assert.ok(next && next.rider_id !== offer.rider_id, 'offered to a different rider');
});

test('accept racing expiry: never both expired and assigned', async () => {
  for (let i = 0; i < 15; i++) {
    await ctx.pool.query('TRUNCATE order_events, offers, jobs, orders, riders, users CASCADE');
    await ctx.loc.sweepOffline(Date.now() + 1e9);
    const a = await createActors(ctx, { riders: 2, restaurants: 1, customers: 1, near });
    const [orderId] = await readyOrders(1, a.restaurants[0].id, a.customers[0].id);
    await dispatchOrder(ctx, orderId);
    const [offer] = await pendingOffers(orderId);
    await ctx.pool.query("UPDATE offers SET expires_at = now() + interval '15 milliseconds' WHERE id=$1", [offer.id]);
    await new Promise((r) => setTimeout(r, 10 + Math.random() * 10));
    await Promise.allSettled([acceptOffer(ctx, { id: offer.rider_id, role: 'rider' }, offer.rider_id, offer.id), expireOffer(ctx, offer.id)]);
    const f = (await ctx.pool.query('SELECT status FROM offers WHERE id=$1', [offer.id])).rows[0].status;
    const o = (await ctx.pool.query('SELECT rider_id FROM orders WHERE id=$1', [orderId])).rows[0];
    if (f === 'ACCEPTED') assert.equal(o.rider_id, offer.rider_id);
    else { assert.equal(f, 'EXPIRED'); assert.equal(o.rider_id, null); }
    assert.equal((await auditInvariants(ctx)).ok, true);
  }
});

test('stress: 40 riders (cap 2) x 160 orders with greedy concurrent riders -> zero double assignment', async () => {
  const a = await createActors(ctx, { riders: 40, restaurants: 8, customers: 20, near, rider_capacity: 2 });
  const orders: string[] = [];
  for (let i = 0; i < 160; i++) orders.push(...(await readyOrders(1, a.restaurants[i % 8].id, a.customers[i % 20].id)));
  ctx.queue.start();
  for (const id of orders) await ctx.queue.enqueue(ctx.pool, 'dispatch', { orderId: id }, { dedupeKey: `dispatch:${id}` });
  // every rider polls and tries to accept every offer it sees, twice, concurrently (hostile client)
  const deadline = Date.now() + 15_000;
  await Promise.all(a.riders.map(async (r) => {
    while (Date.now() < deadline) {
      const res = await app.inject({ method: 'GET', url: `/api/riders/${r.id}/offers`, headers: { authorization: `Bearer ${r.token}` } });
      const offs = res.json().offers as any[];
      await Promise.all(offs.flatMap((f) => [0, 1].map(() => app.inject({ method: 'POST', url: `/api/riders/${r.id}/offers/${f.offer_id}/accept`, headers: { authorization: `Bearer ${r.token}` } }))));
      const assigned = (await ctx.pool.query('SELECT count(*)::int AS n FROM orders WHERE rider_id IS NOT NULL')).rows[0].n;
      if (assigned >= 80) break; // 40 riders x capacity 2
      await new Promise((res2) => setTimeout(res2, 50));
    }
  }));
  await ctx.queue.stop();
  const audit = await auditInvariants(ctx);
  assert.equal(audit.ok, true, JSON.stringify(audit.checks));
  const assigned = (await ctx.pool.query('SELECT count(*)::int AS n FROM orders WHERE rider_id IS NOT NULL')).rows[0].n;
  assert.ok(assigned >= 70, `most capacity used (assigned ${assigned}/80)`);
  const perRider = await ctx.pool.query('SELECT max(c)::int AS m FROM (SELECT count(*) c FROM orders WHERE rider_id IS NOT NULL GROUP BY rider_id) x');
  assert.ok(perRider.rows[0].m <= 2, 'no rider above capacity');
});

test('riders silent for 60s go offline and stop receiving offers', async () => {
  const a = await createActors(ctx, { riders: 2, restaurants: 1, customers: 1, near });
  // rider 0 pinged 61s ago, rider 1 now
  await ctx.loc.ping(a.riders[0].id, near, Date.now() - 61_000);
  await ctx.loc.ping(a.riders[1].id, { lat: near.lat + 0.02, lng: near.lng }, Date.now());
  await sweep(ctx);
  const s0 = await app.inject({ method: 'GET', url: `/api/riders/${a.riders[0].id}`, headers: { authorization: `Bearer ${a.riders[0].token}` } });
  assert.equal(s0.json().status, 'offline');
  const [orderId] = await readyOrders(1, a.restaurants[0].id, a.customers[0].id);
  await dispatchOrder(ctx, orderId);
  const [offer] = await pendingOffers(orderId);
  assert.equal(offer.rider_id, a.riders[1].id, 'only the online rider is offered, even though the offline one is nearer');
});

test('payment webhook: forged, replayed, idempotent, amount-checked', async () => {
  const a = await createActors(ctx, { riders: 0, restaurants: 1, customers: 1, near });
  const created = await app.inject({ method: 'POST', url: '/api/orders', payload: { restaurant_id: a.restaurants[0].id, items: [{ name: 'Thali', qty: 1, price: 250 }] }, headers: { authorization: `Bearer ${a.customers[0].token}`, 'idempotency-key': 'k1' } });
  const order = created.json();
  const send = (raw: string, sig: string) => app.inject({ method: 'POST', url: '/api/payments/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-signature': sig } });
  const raw = JSON.stringify({ id: 'evt_A', type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  assert.equal((await send(raw, sign('not-the-secret', raw))).statusCode, 401);
  const bad = JSON.stringify({ id: 'evt_B', type: 'payment.succeeded', data: { order_id: order.id, amount: 1 } });
  assert.equal((await send(bad, sign('whsec_aiopen_r2_test', bad))).json().error.code, 'PAYMENT_AMOUNT_MISMATCH');
  const sig = sign('whsec_aiopen_r2_test', raw);
  const results = await Promise.all(Array.from({ length: 8 }, () => send(raw, sig)));
  assert.equal(results.filter((r) => r.statusCode === 200).length, 1, 'one delivery processed');
  assert.ok(results.filter((r) => r.statusCode !== 200).every((r) => r.json().error.code === 'WEBHOOK_REPLAYED'));
  const resigned = await send(raw, sign('whsec_aiopen_r2_test', raw, Math.floor(Date.now() / 1000) - 5));
  assert.equal(resigned.json().duplicate, true);
  const ev = await ctx.pool.query("SELECT count(*)::int AS n FROM order_events WHERE type='PAYMENT_SUCCEEDED'");
  assert.equal(ev.rows[0].n, 1, 'side effect applied once');
});
