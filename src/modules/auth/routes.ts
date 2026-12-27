import type { FastifyInstance } from 'fastify';
import crypto from 'node:crypto';
import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { authenticate, checkPassword, hashPassword, signToken, type Role } from '../../lib/auth.js';
import { AppError, conflict } from '../../lib/errors.js';
import { randomNear } from '../../lib/geo.js';
import { bearer, errors } from '../../schemas.js';

export async function seedUsers(ctx: AppContext) {
  const base = { lat: 12.9716, lng: 77.5946 };
  const seeds: { email: string; password: string; role: Role; name: string }[] = [
    { email: config.adminEmail, password: config.adminPassword, role: 'admin', name: 'Ops Admin' },
  ];
  if (config.seedDemo) {
    seeds.push(
      { email: 'customer@tomato.dev', password: 'customer123', role: 'customer', name: 'Demo Customer' },
      { email: 'restaurant@tomato.dev', password: 'restaurant123', role: 'restaurant', name: 'Demo Biryani House' },
      { email: 'rider@tomato.dev', password: 'rider123', role: 'rider', name: 'Demo Rider' },
    );
  }
  for (const s of seeds) {
    const p = randomNear(base, 1500);
    const id = crypto.randomUUID();
    const r = await ctx.pool.query('INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING RETURNING id',
      [id, s.role, s.name, s.email, hashPassword(s.password), p.lat, p.lng]);
    if (r.rowCount && s.role === 'rider') await ctx.pool.query('INSERT INTO riders (id, capacity) VALUES ($1, 2)', [id]);
  }
}

export async function authRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post<{ Body: { email: string; password: string } }>('/api/auth/login', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      tags: ['Auth'], summary: 'Log in with email + password → JWT',
      body: { type: 'object', required: ['email', 'password'], properties: { email: { type: 'string', format: 'email', example: 'admin@tomato.dev' }, password: { type: 'string', minLength: 1, example: 'admin123' } } },
      response: errors(400, 401),
    },
  }, async (req) => {
    const r = await ctx.pool.query('SELECT id, role, name, email, password_hash FROM users WHERE lower(email)=lower($1)', [req.body.email]);
    const u = r.rows[0];
    if (!u || !checkPassword(req.body.password, u.password_hash)) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
    return { token: signToken({ id: u.id, role: u.role }), user: { id: u.id, role: u.role, name: u.name, email: u.email } };
  });

  app.post<{ Body: { role: Role; name: string; email: string; password: string; lat?: number; lng?: number; capacity?: number } }>('/api/auth/register', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: {
      tags: ['Auth'], summary: 'Self-register a customer, restaurant or rider',
      body: {
        type: 'object', required: ['role', 'name', 'email', 'password'], additionalProperties: false,
        properties: {
          role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, name: { type: 'string', minLength: 1, maxLength: 100 },
          email: { type: 'string', format: 'email' }, password: { type: 'string', minLength: 8, maxLength: 128 },
          lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 }, capacity: { type: 'integer', minimum: 1, maximum: 10 },
        },
      },
      response: errors(400, 409),
    },
  }, async (req, reply) => {
    const b = req.body;
    const id = crypto.randomUUID();
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      const ins = await client.query('INSERT INTO users (id, role, name, email, password_hash, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING RETURNING id',
        [id, b.role, b.name, b.email.toLowerCase(), hashPassword(b.password), b.lat ?? null, b.lng ?? null]);
      if (!ins.rowCount) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      if (b.role === 'rider') await client.query('INSERT INTO riders (id, capacity) VALUES ($1,$2)', [id, b.capacity ?? 2]);
      if (b.role === 'restaurant' && (b.lat == null || b.lng == null)) throw new AppError(400, 'VALIDATION_ERROR', 'Restaurants must provide lat and lng');
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    reply.code(201);
    return { token: signToken({ id, role: b.role }), user: { id, role: b.role, name: b.name, email: b.email.toLowerCase() } };
  });

  app.get('/api/auth/me', { schema: { tags: ['Auth'], summary: 'Who am I', security: bearer, response: errors(401) } }, async (req) => {
    const who = authenticate(req);
    const r = await ctx.pool.query('SELECT id, role, name, email, lat, lng FROM users WHERE id=$1', [who.id]);
    return r.rows[0] ?? { id: who.id, role: who.role };
  });
}
