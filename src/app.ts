import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import type { AppContext } from './context.js';
import { AppError } from './lib/errors.js';
import { tokenFrom, verifyToken } from './lib/auth.js';
import { orderRoutes } from './modules/orders/routes.js';
import { riderRoutes } from './modules/riders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { evalRoutes } from './modules/eval/routes.js';
import { authRoutes } from './modules/auth/routes.js';
import { adminRoutes } from './modules/admin/routes.js';
import { supportRoutes } from './modules/support/routes.js';
import { markActivity } from './modules/dispatch/dispatcher.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = [path.resolve(here, '../public'), path.resolve(here, '../../public')].find((p) => fs.existsSync(p));

export async function buildApp(ctx: AppContext, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? (config.env !== 'test' ? { level: process.env.LOG_LEVEL ?? 'info' } : false),
    genReqId: (req) => (req.headers['x-request-id'] as string) || crypto.randomUUID(),
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    ajv: { customOptions: { allErrors: true, coerceTypes: 'array', removeAdditional: false, useDefaults: true, keywords: ['example'] } },
  });
  // response schemas are for documentation only; never let serialization drop fields
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));

  // ---- one error format for everything ----
  app.setErrorHandler((err: FastifyError & Partial<AppError>, req, reply) => {
    let status = 500, code = 'INTERNAL_ERROR', message = 'Something went wrong', details: unknown;
    if (err instanceof AppError) { status = err.statusCode; code = err.code; message = err.message; details = err.details; }
    else if (err.validation) {
      status = 400; code = 'VALIDATION_ERROR'; message = `Invalid ${err.validationContext ?? 'request'}: ${err.message}`;
      details = err.validation.map((v: any) => ({ field: (v.instancePath || v.params?.missingProperty || '').replace(/^\//, '').replace(/\//g, '.') || v.params?.missingProperty, message: v.message }));
    } else if (err.statusCode === 429) { status = 429; code = 'RATE_LIMITED'; message = err.message; }
    else if (err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || (err as any).type === 'entity.parse.failed' || err instanceof SyntaxError) { status = 400; code = 'INVALID_JSON'; message = 'Request body is not valid JSON'; }
    else if (err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY') { status = 400; code = 'VALIDATION_ERROR'; message = 'Request body is required'; }
    else if (err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') { status = 415; code = 'UNSUPPORTED_MEDIA_TYPE'; message = 'Content-Type must be application/json'; }
    else if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') { status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'Request body too large'; }
    else if ((err as any).code === '22P02') { status = 400; code = 'VALIDATION_ERROR'; message = 'Malformed identifier'; }
    else if ((err as any).code === '23505') { status = 409; code = 'CONFLICT'; message = 'Conflicting concurrent update, please retry'; }
    else if ((err as any).code === '23514') { status = 409; code = 'CAPACITY_EXCEEDED'; message = 'Operation would violate rider capacity'; }
    else if (err.statusCode && err.statusCode < 500) { status = err.statusCode; code = (err.code as string) || 'BAD_REQUEST'; message = err.message; }
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    reply.code(status).send({ error: { code, message, ...(details !== undefined ? { details } : {}), request_id: req.id } });
  });
  app.addHook('onRequest', async (req) => { if (req.method !== 'GET') markActivity(); });
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: { code: 'ROUTE_NOT_FOUND', message: `No route for ${req.method} ${req.url.split('?')[0]}`, request_id: req.id } });
  });

  await app.register(cors, { origin: true, exposedHeaders: ['Idempotent-Replayed', 'X-Request-Id'] });
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMin,
    timeWindow: '1 minute',
    redis: ctx.redis ?? undefined,
    nameSpace: 'tomato-rl:',
    // per authenticated user (so one NAT'd test harness with many actors is not throttled as one), else per IP
    keyGenerator: (req) => { try { const t = tokenFrom(req); if (t) return `u:${verifyToken(t).id}`; } catch { /* fall through */ } return `ip:${req.ip}`; },
    allowList: (req) => req.url.startsWith('/docs') || req.url === '/health' || req.url.startsWith('/api/health'),
    errorResponseBuilder: (req, c) => ({ statusCode: 429, error: { code: 'RATE_LIMITED', message: `Rate limit exceeded: ${c.max} requests per ${c.after}`, request_id: req.id } }),
  });
  await app.register(websocket);
  await app.register(swagger, {
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'Tomato Live — dispatch & live tracking API',
        version: '1.0.0',
        description: 'Order API, async queue-driven dispatch, Redis-GEO rider locations, realtime tracking (SSE + WebSocket), signed payment webhooks, AI support.\n\n' +
          'Auth: `Authorization: Bearer <JWT>` (roles: customer, restaurant, rider, admin). Get tokens from `POST /api/auth/login` or `POST /api/eval/actors`.\n\n' +
          'Errors always look like `{"error": {"code", "message", "details?", "request_id"}}`.\n\n' +
          'WebSocket: `GET /api/ws?token=JWT`, send `{"action":"subscribe","order_id":"..."}`; receives the same events as the SSE stream (`snapshot`, `status`, `assigned`, `location`, `dispatch`).',
      },
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      tags: [
        { name: 'Orders' }, { name: 'Tracking' }, { name: 'Riders' }, { name: 'Payments' }, { name: 'AI support' }, { name: 'Auth' }, { name: 'Admin / Ops' }, { name: 'Eval hooks' },
      ],
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs', uiConfig: { docExpansion: 'list', deepLinking: true, persistAuthorization: true } });
  if (publicDir) await app.register(fastifyStatic, { root: publicDir, prefix: '/', index: ['index.html'] });

  app.get('/health', { schema: { hide: true } }, async () => ({ status: 'ok' }));
  app.get('/api/health', { schema: { tags: ['Admin / Ops'], summary: 'Liveness + dependency health' } }, async (_req, reply) => {
    const t0 = Date.now();
    const db = await ctx.pool.query('SELECT 1').then(() => 'ok', (e) => `error: ${e.message}`);
    const redis = ctx.redis ? await ctx.redis.ping().then(() => 'ok', (e) => `error: ${e.message}`) : 'not configured (in-memory location store)';
    const ok = db === 'ok' && (!ctx.redis || redis === 'ok');
    reply.code(ok ? 200 : 503);
    return { status: ok ? 'ok' : 'degraded', db, redis, eval_hooks: config.evalEnabled, ai_support: config.anthropicApiKey ? `claude (${config.anthropicModel})` : 'rules engine', latency_ms: Date.now() - t0, time: new Date().toISOString() };
  });

  await authRoutes(app, ctx);
  await orderRoutes(app, ctx);
  await riderRoutes(app, ctx);
  await paymentRoutes(app, ctx);
  await supportRoutes(app, ctx);
  await adminRoutes(app, ctx);
  await evalRoutes(app, ctx);
  return app;
}
