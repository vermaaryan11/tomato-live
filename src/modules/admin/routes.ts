import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context.js';
import { requireRole } from '../../lib/auth.js';
import { openSse } from '../../lib/sse.js';
import { bearer } from '../../schemas.js';
import { serializeOrder } from '../orders/service.js';
import { surgeAt } from '../orders/pricing.js';

/** Invariant audit: proves (from the data, not the code) that dispatch never double-assigned or overloaded anyone. */
export async function auditInvariants(ctx: AppContext) {
  const q = async (sql: string) => (await ctx.pool.query(sql)).rows;
  const [doubleAccepted, mismatchedRider, overCapacity, counterDrift, multiPending, totals] = await Promise.all([
    q(`SELECT order_id, count(*)::int AS accepted_offers FROM offers WHERE status='ACCEPTED' GROUP BY order_id HAVING count(*) > 1`),
    q(`SELECT o.id AS order_id, o.rider_id, f.rider_id AS accepted_rider FROM orders o JOIN offers f ON f.order_id=o.id AND f.status='ACCEPTED' WHERE o.rider_id IS DISTINCT FROM f.rider_id`),
    q(`SELECT r.id AS rider_id, r.capacity, count(o.id)::int AS active FROM riders r JOIN orders o ON o.rider_id=r.id AND o.status IN ('READY','PICKED_UP') GROUP BY r.id HAVING count(o.id) > r.capacity`),
    q(`SELECT r.id AS rider_id, r.active_orders, coalesce(a.n,0)::int AS actual_active, r.pending_offers, coalesce(p.n,0)::int AS actual_pending
         FROM riders r
         LEFT JOIN (SELECT rider_id, count(*) n FROM orders WHERE status IN ('READY','PICKED_UP') AND rider_id IS NOT NULL GROUP BY rider_id) a ON a.rider_id=r.id
         LEFT JOIN (SELECT rider_id, count(*) n FROM offers WHERE status='PENDING' GROUP BY rider_id) p ON p.rider_id=r.id
        WHERE r.active_orders <> coalesce(a.n,0) OR r.pending_offers <> coalesce(p.n,0)`),
    q(`SELECT order_id, count(*)::int FROM offers WHERE status='PENDING' GROUP BY order_id HAVING count(*) > 1`),
    q(`SELECT (SELECT count(*)::int FROM orders) AS orders, (SELECT count(*)::int FROM orders WHERE rider_id IS NOT NULL) AS assigned,
              (SELECT count(*)::int FROM offers) AS offers, (SELECT count(*)::int FROM riders) AS riders`),
  ]);
  const ok = !doubleAccepted.length && !mismatchedRider.length && !overCapacity.length && !counterDrift.length && !multiPending.length;
  return {
    ok,
    checks: {
      orders_with_two_accepted_offers: doubleAccepted.length,
      orders_whose_rider_differs_from_accepted_offer: mismatchedRider.length,
      riders_over_capacity: overCapacity.length,
      rider_counter_drift: counterDrift.length,
      orders_with_multiple_live_offers: multiPending.length,
    },
    totals: totals[0],
    violations: { doubleAccepted, mismatchedRider, overCapacity, counterDrift, multiPending },
  };
}

export async function metrics(ctx: AppContext) {
  const [byStatus, latency, offers, jobs] = await Promise.all([
    ctx.pool.query(`SELECT status, count(*)::int AS n FROM orders GROUP BY status`),
    ctx.pool.query(`SELECT count(*)::int AS n,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM assigned_at - ready_at)) AS p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM assigned_at - ready_at)) AS p95,
        max(EXTRACT(EPOCH FROM assigned_at - ready_at)) AS max
      FROM orders WHERE assigned_at IS NOT NULL AND ready_at IS NOT NULL`),
    ctx.pool.query(`SELECT status, count(*)::int AS n, count(*) FILTER (WHERE batched)::int AS batched FROM offers GROUP BY status`),
    ctx.pool.query(`SELECT count(*) FILTER (WHERE NOT dead)::int AS queued, count(*) FILTER (WHERE dead)::int AS dead FROM jobs`),
  ]);
  const online = await ctx.loc.onlineAll();
  const l = latency.rows[0];
  const r1 = (x: any) => (x == null ? null : Math.round(Number(x) * 100) / 100);
  return {
    orders_by_status: Object.fromEntries(byStatus.rows.map((r) => [r.status, r.n])),
    riders_online: online.length,
    assignment_latency_seconds: { count: l.n, p50: r1(l.p50), p95: r1(l.p95), max: r1(l.max) },
    offers_by_status: Object.fromEntries(offers.rows.map((r) => [r.status, r.n])),
    batched_offers: offers.rows.reduce((s, r) => s + r.batched, 0),
    queue: { ...jobs.rows[0], processed_by_this_instance: ctx.queue.processed, failed_attempts_this_instance: ctx.queue.failed },
    location_store: ctx.redis ? 'redis-geo' : 'in-memory',
  };
}

export async function adminRoutes(app: FastifyInstance, ctx: AppContext) {
  const admin = { preHandler: requireRole('admin') };
  app.get('/api/admin/audit', { ...admin, schema: { tags: ['Admin / Ops'], summary: 'Dispatch invariant audit (double assignment, capacity, counter drift)', security: bearer } }, async () => auditInvariants(ctx));
  app.get('/api/admin/metrics', { ...admin, schema: { tags: ['Admin / Ops'], summary: 'Operational metrics (assignment latency, offers, queue)', security: bearer } }, async () => metrics(ctx));
  app.get('/api/admin/riders', { ...admin, schema: { tags: ['Admin / Ops'], summary: 'Online riders with positions and load', security: bearer } }, async () => {
    const online = await ctx.loc.onlineAll();
    const ids = online.map((o) => o.riderId);
    const load = ids.length ? (await ctx.pool.query('SELECT id, capacity, active_orders, pending_offers FROM riders WHERE id = ANY($1::uuid[])', [ids])).rows : [];
    const m = new Map(load.map((r) => [r.id, r]));
    return { riders: online.map((o) => ({ id: o.riderId, lat: o.lat, lng: o.lng, heading: o.heading, speed_mps: o.speedMps, last_seen_at: new Date(o.ts).toISOString(), ...(m.get(o.riderId) ?? {}) })) };
  });
  app.get<{ Querystring: { limit?: number } }>('/api/admin/orders', { ...admin, schema: { tags: ['Admin / Ops'], summary: 'Active orders', security: bearer, querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 1000, default: 300 } } } } }, async (req) => {
    const r = await ctx.pool.query(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') OR updated_at > now() - interval '2 minutes' ORDER BY created_at DESC LIMIT $1`, [req.query.limit ?? 300]);
    return { orders: r.rows.map(serializeOrder) };
  });
  app.get<{ Querystring: { lat: number; lng: number } }>('/api/surge', {
    preHandler: requireRole(),
    schema: { tags: ['Admin / Ops'], summary: 'Surge multiplier at a point (demand vs supply within 3 km)', security: bearer, querystring: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } } },
  }, async (req) => surgeAt(ctx, { lat: req.query.lat, lng: req.query.lng }));
  app.get('/api/admin/stream', { schema: { tags: ['Admin / Ops'], summary: 'Live ops feed (SSE): rider moves, offers, assignments, status changes', security: bearer, querystring: { type: 'object', properties: { token: { type: 'string' } } } } }, async (req, reply) => {
    await requireRole('admin')(req);
    const sse = openSse(req, reply);
    sse.onClose(ctx.bus.subscribe('ops', (m) => sse.send(m.type ?? 'message', m)));
    sse.send('hello', { at: new Date().toISOString() });
  });
}
