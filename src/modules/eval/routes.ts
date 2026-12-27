import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { AppError, badRequest } from '../../lib/errors.js';
import { signToken } from '../../lib/auth.js';
import { isValidLatLng, randomNear } from '../../lib/geo.js';
import { requireRole } from '../../lib/auth.js';
import { runSimulation } from '../../sim/simulator.js';

let sim: { running: boolean; startedAt: string | null; log: string[]; summary: unknown; signal: { stop: boolean } } = { running: false, startedAt: null, log: [], summary: null, signal: { stop: false } };

const DEFAULT_NEAR = { lat: 12.9716, lng: 77.5946 }; // Bengaluru

export async function createActors(ctx: AppContext, body: any) {
  const n = (k: string, max: number) => {
    const v = body?.[k] ?? 0;
    if (!Number.isInteger(v) || v < 0 || v > max) throw badRequest('VALIDATION_ERROR', `${k} must be an integer 0..${max}`, { field: k });
    return v as number;
  };
  const riders = n('riders', 5000), restaurants = n('restaurants', 1000), customers = n('customers', 10000);
  const capacity = body?.rider_capacity ?? 2;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10) throw badRequest('VALIDATION_ERROR', 'rider_capacity must be an integer 1..10', { field: 'rider_capacity' });
  const near = body?.near ? { lat: Number(body.near.lat ?? body.near.latitude), lng: Number(body.near.lng ?? body.near.lon ?? body.near.longitude) } : DEFAULT_NEAR;
  if (!isValidLatLng(near)) throw badRequest('VALIDATION_ERROR', 'near must be {lat, lng}', { field: 'near' });

  const mk = (role: string, count: number, spreadM: number) =>
    Array.from({ length: count }, (_, i) => ({ id: crypto.randomUUID(), role, name: `${role}-${i + 1}`, ...randomNear(near, spreadM) }));
  const rs = mk('rider', riders, 2500), rest = mk('restaurant', restaurants, 2000), cs = mk('customer', customers, 3000);
  const all = [...rs, ...rest, ...cs];
  if (all.length) {
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO users (id, role, name, lat, lng) SELECT * FROM unnest($1::uuid[], $2::text[], $3::text[], $4::float8[], $5::float8[])`,
        [all.map((a) => a.id), all.map((a) => a.role), all.map((a) => a.name), all.map((a) => a.lat), all.map((a) => a.lng)]);
      if (rs.length) await client.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2', [rs.map((r) => r.id), capacity]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
  }
  // Riders start online at their seeded position (they go offline after 60 s without pings).
  const now = Date.now();
  await Promise.all(rs.map((r) => ctx.loc.ping(r.id, { lat: r.lat, lng: r.lng }, now)));
  for (const r of rs) ctx.bus.publish('ops', { type: 'rider', rider_id: r.id, lat: r.lat, lng: r.lng, ts: now });

  return {
    riders: rs.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'rider' }), capacity })),
    restaurants: rest.map((r) => ({ id: r.id, token: signToken({ id: r.id, role: 'restaurant' }) })),
    customers: cs.map((c) => ({ id: c.id, token: signToken({ id: c.id, role: 'customer' }) })),
  };
}

export async function evalRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post('/api/eval/actors', {
    config: { rateLimit: false },
    schema: {
      tags: ['Eval hooks'], summary: 'Create test actors (enabled with EVAL_ENABLED=true)',
      description: 'Creates riders/restaurants/customers placed randomly near `near` (riders ≤2.5 km, restaurants ≤2 km, customers ≤3 km). Riders start online at their seeded position. Returns JWTs.',
      body: {
        type: 'object', additionalProperties: true,
        properties: { riders: { type: 'integer', example: 100 }, restaurants: { type: 'integer', example: 20 }, customers: { type: 'integer', example: 50 }, near: { type: 'object', properties: { lat: { type: 'number', example: 12.9716 }, lng: { type: 'number', example: 77.5946 } } }, rider_capacity: { type: 'integer', example: 2 } },
      },
    },
  }, async (req, reply) => {
    if (!config.evalEnabled) throw new AppError(404, 'ROUTE_NOT_FOUND', 'Eval hooks are disabled (set EVAL_ENABLED=true)');
    reply.code(201);
    return createActors(ctx, req.body);
  });

  app.post<{ Body: { riders?: number; orders?: number; duration_sec?: number; near?: { lat: number; lng: number } } }>('/api/eval/simulate', {
    preHandler: requireRole('admin'),
    schema: {
      tags: ['Eval hooks'], summary: 'Start the built-in traffic simulator in-process (admin, demo)', security: [{ bearerAuth: [] }],
      body: { type: 'object', nullable: true, properties: { riders: { type: 'integer', minimum: 1, maximum: 200, default: 40 }, orders: { type: 'integer', minimum: 1, maximum: 400, default: 60 }, duration_sec: { type: 'integer', minimum: 10, maximum: 300, default: 60 }, near: { type: 'object', properties: { lat: { type: 'number' }, lng: { type: 'number' } } } } },
    },
  }, async (req, reply) => {
    if (!config.evalEnabled) throw new AppError(404, 'ROUTE_NOT_FOUND', 'Eval hooks are disabled');
    if (sim.running) throw new AppError(409, 'SIMULATION_RUNNING', 'A simulation is already running', { started_at: sim.startedAt });
    const b = req.body ?? {};
    sim = { running: true, startedAt: new Date().toISOString(), log: [], summary: null, signal: { stop: false } };
    const signal = sim.signal;
    runSimulation({
      baseUrl: `http://127.0.0.1:${config.port}`, riders: b.riders ?? 40, restaurants: 8, customers: 20, orders: b.orders ?? 60, durationSec: b.duration_sec ?? 60,
      near: b.near, maxRuntimeSec: (b.duration_sec ?? 60) + 150, adminPassword: config.adminPassword, adminEmail: config.adminEmail, webhookSecret: config.webhookSecret,
      signal, log: (m) => { sim.log.push(`${new Date().toISOString().slice(11, 19)} ${m}`); if (sim.log.length > 200) sim.log.shift(); },
    }).then((s) => { sim.summary = s; }).catch((e) => { sim.log.push(`error: ${e.message}`); }).finally(() => { sim.running = false; });
    reply.code(202);
    return { started: true, started_at: sim.startedAt };
  });
  app.get('/api/eval/simulate', { preHandler: requireRole('admin'), schema: { tags: ['Eval hooks'], summary: 'Simulator status, log and summary', security: [{ bearerAuth: [] }] } }, async () => ({ running: sim.running, started_at: sim.startedAt, log: sim.log.slice(-30), summary: sim.summary }));
  app.delete('/api/eval/simulate', { preHandler: requireRole('admin'), schema: { tags: ['Eval hooks'], summary: 'Stop the running simulation', security: [{ bearerAuth: [] }] } }, async () => { sim.signal.stop = true; return { stopping: sim.running }; });
}
