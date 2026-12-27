import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context.js';
import { authenticate, requireRole } from '../../lib/auth.js';
import { openSse } from '../../lib/sse.js';
import { bearer, errors, orderSchema, uuidParam } from '../../schemas.js';
import { assertCanView, createOrder, getOrderRow, orderView, serializeOrder, transitionOrder } from './service.js';
import { parseStatus, STATUSES, TERMINAL } from './stateMachine.js';
import { forbidden } from '../../lib/errors.js';

export async function orderRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post('/api/orders', {
    preHandler: requireRole('customer', 'admin'),
    schema: {
      tags: ['Orders'], summary: 'Place an order (idempotent)', security: bearer,
      description: 'Requires an `Idempotency-Key` header. Replaying the same key with the same body returns the original order (200, header `Idempotent-Replayed: true`); the same key with a different body is rejected with 422 IDEMPOTENCY_KEY_REUSED. `dropoff` defaults to the customer\'s saved location. Item `price` defaults to the mock menu price (199) when omitted. Aliases such as `quantity`, `delivery_location`, `latitude/longitude` are accepted.',
      headers: { type: 'object', properties: { 'idempotency-key': { type: 'string', description: 'Unique per logical order, e.g. a UUID' } } },
      body: {
        type: 'object', additionalProperties: true,
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', items: { type: 'object', additionalProperties: true, properties: { name: { type: 'string', example: 'Paneer Tikka' }, qty: { type: 'integer', minimum: 1, example: 2 }, price: { type: 'number', minimum: 0, example: 249 } } } },
          dropoff: { type: 'object', properties: { lat: { type: 'number', example: 12.9352 }, lng: { type: 'number', example: 77.6245 } } },
          notes: { type: 'string' },
        },
      },
      response: { 201: orderSchema, 200: orderSchema, ...errors(400, 401, 403, 404, 422) },
    },
  }, async (req, reply) => {
    const who = authenticate(req);
    const key = (req.headers['idempotency-key'] as string | undefined) ?? undefined;
    const { order, replayed } = await createOrder(ctx, who, key, req.body);
    if (!replayed) ctx.bus.publish('ops', { type: 'order', order_id: order.id, status: order.status, pickup: { lat: order.pickup_lat, lng: order.pickup_lng }, dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng } });
    reply.header('Idempotent-Replayed', String(replayed)).code(replayed ? 200 : 201);
    return { ...serializeOrder(order), idempotent_replay: replayed };
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id', {
    preHandler: requireRole(),
    schema: { tags: ['Orders'], summary: 'Get an order (with live rider position and ETA)', security: bearer, params: uuidParam('id'), response: { 200: orderSchema, ...errors(401, 403, 404) } },
  }, async (req) => {
    const who = authenticate(req);
    const o = await getOrderRow(ctx.pool, req.params.id);
    await assertCanView(ctx, who, o);
    return orderView(ctx, o);
  });

  app.get<{ Querystring: { status?: string; limit?: number } }>('/api/orders', {
    preHandler: requireRole(),
    schema: { tags: ['Orders'], summary: 'List my orders (admin: all)', security: bearer, querystring: { type: 'object', properties: { status: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 } } } },
  }, async (req) => {
    const who = authenticate(req);
    const where: string[] = []; const args: any[] = [];
    if (who.role === 'customer') { args.push(who.id); where.push(`customer_id=$${args.length}`); }
    if (who.role === 'restaurant') { args.push(who.id); where.push(`restaurant_id=$${args.length}`); }
    if (who.role === 'rider') { args.push(who.id); where.push(`rider_id=$${args.length}`); }
    if (req.query.status) { args.push(parseStatus(req.query.status)); where.push(`status=$${args.length}`); }
    args.push(req.query.limit ?? 50);
    const r = await ctx.pool.query(`SELECT * FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${args.length}`, args);
    return { orders: r.rows.map(serializeOrder) };
  });

  app.post<{ Params: { id: string }; Body: { status: string; reason?: string } }>('/api/orders/:id/status', {
    preHandler: requireRole(),
    schema: {
      tags: ['Orders'], summary: 'Move an order through the state machine', security: bearer,
      description: `Legal: PLACED→ACCEPTED (restaurant, only after payment.succeeded) → READY (restaurant; triggers async dispatch) → PICKED_UP (assigned rider) → DELIVERED (assigned rider).
Cancellation: customer from PLACED/ACCEPTED; restaurant from PLACED/ACCEPTED/READY; admin from any non-terminal state. Illegal transitions → 409 ILLEGAL_TRANSITION.`,
      params: uuidParam('id'),
      body: { type: 'object', required: ['status'], properties: { status: { type: 'string', enum: [...STATUSES, ...STATUSES.map((s) => s.toLowerCase())] }, reason: { type: 'string', maxLength: 500 } } },
      response: { 200: orderSchema, ...errors(400, 401, 403, 404, 409) },
    },
  }, async (req) => {
    const who = authenticate(req);
    const to = parseStatus(req.body.status);
    await getOrderRow(ctx.pool, req.params.id); // 404 for malformed / unknown ids before locking
    const o = await transitionOrder(ctx, who, req.params.id, to, req.body.reason);
    return orderView(ctx, o);
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id/events', {
    preHandler: requireRole(),
    schema: { tags: ['Orders'], summary: 'Audit timeline of an order', security: bearer, params: uuidParam('id') },
  }, async (req) => {
    const who = authenticate(req);
    const o = await getOrderRow(ctx.pool, req.params.id);
    await assertCanView(ctx, who, o);
    const r = await ctx.pool.query('SELECT type, actor_role, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [o.id]);
    return { order_id: o.id, events: r.rows };
  });

  app.get<{ Params: { id: string } }>('/api/orders/:id/track', {
    schema: {
      tags: ['Tracking'], summary: 'Live tracking stream (Server-Sent Events)', security: bearer, params: uuidParam('id'),
      querystring: { type: 'object', properties: { token: { type: 'string', description: 'JWT (EventSource cannot set headers)' } } },
      description: `text/event-stream. Events:
- \`snapshot\` — full order view (status, rider location, ETA) on connect
- \`status\` — {status, previous_status, eta}
- \`assigned\` — rider assigned {rider, eta}
- \`location\` — rider moved {rider:{lat,lng,heading,speed_mps}, eta} (every rider ping, ~5 s)
- \`eta\` — periodic ETA refresh (every 15 s)
- \`dispatch\` — {state: offered|reassigning}
The stream closes after DELIVERED or CANCELLED.`,
    },
  }, async (req, reply) => {
    const who = authenticate(req);
    const o = await getOrderRow(ctx.pool, req.params.id);
    await assertCanView(ctx, who, o);
    const sse = openSse(req, reply);
    const unsub = ctx.bus.subscribe(`order:${o.id}`, (msg) => {
      sse.send(msg.type ?? 'message', msg);
      if (msg.type === 'status' && TERMINAL.includes(msg.status)) setTimeout(() => sse.close(), 250);
    });
    sse.onClose(unsub);
    sse.send('snapshot', await orderView(ctx, o));
    if (TERMINAL.includes(o.status)) { setTimeout(() => sse.close(), 250); return; }
    const t = setInterval(async () => {
      try {
        const cur = await getOrderRow(ctx.pool, o.id);
        const v = await orderView(ctx, cur);
        sse.send('eta', { type: 'eta', order_id: o.id, status: cur.status, rider: v.rider, eta: v.eta });
      } catch { /* transient */ }
    }, 15_000);
    sse.onClose(() => clearInterval(t));
  });

  // WebSocket alternative: one socket, many orders.  ws(s)://host/api/ws?token=JWT
  app.get('/api/ws', { websocket: true, schema: { hide: true } } as any, (socket: any, req: any) => {
    let who;
    try { who = authenticate(req); } catch { socket.send(JSON.stringify({ type: 'error', error: { code: 'UNAUTHORIZED', message: 'token query param required' } })); socket.close(4401); return; }
    const subs = new Map<string, () => void>();
    const send = (m: unknown) => { if (socket.readyState === 1) socket.send(JSON.stringify(m)); };
    socket.on('message', async (raw: Buffer) => {
      let m: any;
      try { m = JSON.parse(raw.toString()); } catch { return send({ type: 'error', error: { code: 'INVALID_JSON', message: 'Messages must be JSON' } }); }
      const orderId = String(m.order_id ?? '');
      try {
        if (m.action === 'subscribe') {
          const o = await getOrderRow(ctx.pool, orderId);
          await assertCanView(ctx, who!, o);
          if (!subs.has(orderId)) subs.set(orderId, ctx.bus.subscribe(`order:${orderId}`, send));
          send({ type: 'snapshot', order_id: orderId, order: await orderView(ctx, o) });
        } else if (m.action === 'unsubscribe') {
          subs.get(orderId)?.(); subs.delete(orderId); send({ type: 'unsubscribed', order_id: orderId });
        } else send({ type: 'error', error: { code: 'UNKNOWN_ACTION', message: 'action must be subscribe|unsubscribe' } });
      } catch (e: any) {
        send({ type: 'error', order_id: orderId, error: { code: e.code ?? 'ERROR', message: e.message } });
      }
    });
    socket.on('close', () => subs.forEach((u) => u()));
  });

  void forbidden;
}
