import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context.js';
import { authenticate, requireRole } from '../../lib/auth.js';
import { notFound } from '../../lib/errors.js';
import { bearer, errors } from '../../schemas.js';
import { assertCanView, getOrderRow, type OrderRow } from '../orders/service.js';
import { askSupport } from './agent.js';
import { classifyDelay } from './delay.js';

export async function supportRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post<{ Body: { order_id?: string; question: string } }>('/api/support/ask', {
    preHandler: requireRole(),
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: {
      tags: ['AI support'], summary: 'Ask "where is my order?" / "why is it late?" — answered from real order data via tool calls', security: bearer,
      description: 'Claude (tool use) calls get_order_status, get_eta, get_rider_location, get_order_timeline, classify_delay. Answers are checked by a guardrail against the DB status; contradictions are replaced by a deterministic grounded answer. Without ANTHROPIC_API_KEY the same tools run through a rules engine. `order_id` defaults to the caller\'s most recent order. The response includes the tool-call trace and the ground-truth facts.',
      body: { type: 'object', required: ['question'], properties: { order_id: { type: 'string', format: 'uuid' }, question: { type: 'string', minLength: 1, maxLength: 1000, example: 'Where is my order?' } } },
      response: errors(400, 401, 403, 404),
    },
  }, async (req) => {
    const who = authenticate(req);
    let o: OrderRow;
    if (req.body.order_id) o = await getOrderRow(ctx.pool, req.body.order_id);
    else {
      const r = await ctx.pool.query<OrderRow>('SELECT * FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1', [who.id]);
      if (!r.rowCount) throw notFound('Order');
      o = r.rows[0];
    }
    await assertCanView(ctx, who, o);
    return { order_id: o.id, question: req.body.question, ...(await askSupport(ctx, o, req.body.question)) };
  });

  app.post<{ Body: { order_id: string } }>('/api/support/classify-delay', {
    preHandler: requireRole(),
    schema: { tags: ['AI support'], summary: 'Classify why an order is (or was) late — evidence-backed reasons for ops', security: bearer, body: { type: 'object', required: ['order_id'], properties: { order_id: { type: 'string', format: 'uuid' } } }, response: errors(400, 401, 403, 404) },
  }, async (req) => {
    const who = authenticate(req);
    const o = await getOrderRow(ctx.pool, req.body.order_id);
    await assertCanView(ctx, who, o);
    return classifyDelay(ctx, o);
  });

  app.get('/api/support/delays', {
    preHandler: requireRole('admin'),
    schema: { tags: ['AI support'], summary: 'Ops view: all active late/at-risk orders with classified delay reasons and totals per reason', security: bearer },
  }, async () => {
    const r = await ctx.pool.query<OrderRow>(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 500`);
    const all = await Promise.all(r.rows.map((o) => classifyDelay(ctx, o)));
    const flagged = all.filter((d) => d.is_late || d.reasons.length);
    const byReason: Record<string, number> = {};
    for (const d of flagged) for (const x of d.reasons) byReason[x.code] = (byReason[x.code] ?? 0) + 1;
    return { active_orders: all.length, late_orders: all.filter((d) => d.is_late).length, by_reason: byReason, orders: flagged.map(({ eta, ...d }) => d) };
  });
}
