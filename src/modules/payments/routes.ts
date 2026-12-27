import type { FastifyInstance, FastifyRequest } from 'fastify';
import crypto from 'node:crypto';
import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { txRetry } from '../../db.js';
import { AppError, badRequest, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { authenticate, requireRole } from '../../lib/auth.js';
import { bearer, errors, uuidParam } from '../../schemas.js';
import { getOrderRow, logEvent, type OrderRow } from '../orders/service.js';
import { transitionOrder } from '../orders/service.js';
import { sign, verifySignature } from './signature.js';

declare module 'fastify' { interface FastifyRequest { rawBody?: string } }

/** Accept the amount in major units (523.5) or minor units (52350). */
function amountMatches(amount: number, total: number) {
  return Math.abs(amount - total) < 0.01 || Math.abs(amount - Math.round(total * 100)) < 1;
}

export async function processWebhook(ctx: AppContext, rawBody: string, sigHeader: string | undefined) {
  // 1. authenticity + freshness, on the exact raw bytes
  const fingerprint = verifySignature(sigHeader, rawBody, config.webhookSecret, config.webhookToleranceSec);
  // 2. shape
  let evt: any;
  try { evt = JSON.parse(rawBody); } catch { throw badRequest('INVALID_JSON', 'Webhook body is not valid JSON'); }
  if (!evt || typeof evt.id !== 'string' || !evt.id || typeof evt.type !== 'string') throw badRequest('VALIDATION_ERROR', 'Event must have string id and type');
  const orderId = evt.data?.order_id;
  const amount = Number(evt.data?.amount);

  // 3. idempotency + replay detection + effect, atomically
  const res = await txRetry(ctx.pool, async (tx) => {
    const ins = await tx.query(
      `INSERT INTO payment_events (id, type, order_id, amount, signature, outcome) VALUES ($1,$2,$3,$4,$5,'processing')
       ON CONFLICT DO NOTHING RETURNING id`,
      [evt.id, evt.type, /^[0-9a-f-]{36}$/i.test(String(orderId)) ? orderId : null, Number.isFinite(amount) ? amount : null, fingerprint]);
    if (!ins.rowCount) {
      const prev = await tx.query<{ id: string; signature: string; outcome: string }>('SELECT id, signature, outcome FROM payment_events WHERE id=$1 OR signature=$2', [evt.id, fingerprint]);
      if (prev.rows.some((p) => p.signature === fingerprint)) {
        // byte-identical request seen before: a replay, not a provider retry (retries are re-signed)
        throw new AppError(409, 'WEBHOOK_REPLAYED', 'This exact signed webhook was already received; replay rejected', { event_id: evt.id });
      }
      return { duplicate: true, outcome: prev.rows[0]?.outcome ?? 'processed', order: null as OrderRow | null };
    }

    let outcome = 'ignored';
    let order: OrderRow | null = null;
    if (evt.type === 'payment.succeeded' || evt.type === 'payment.failed') {
      if (!/^[0-9a-f-]{36}$/i.test(String(orderId ?? ''))) throw badRequest('VALIDATION_ERROR', 'data.order_id must be an order UUID');
      const o = await tx.query<OrderRow>('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!o.rowCount) throw notFound('Order');
      order = o.rows[0];
      if (evt.type === 'payment.succeeded') {
        if (!Number.isFinite(amount)) throw badRequest('VALIDATION_ERROR', 'data.amount must be a number');
        if (!amountMatches(amount, order.total)) throw unprocessable('PAYMENT_AMOUNT_MISMATCH', `Paid amount ${amount} does not match order total ${order.total}`, { expected: order.total, received: amount });
        if (order.payment_status === 'PAID') outcome = 'already_paid';
        else if (order.status === 'CANCELLED') {
          outcome = 'refund_issued_order_cancelled';
          order = (await tx.query<OrderRow>("UPDATE orders SET payment_status='REFUNDED', updated_at=now() WHERE id=$1 RETURNING *", [orderId])).rows[0];
        } else {
          outcome = 'payment_recorded';
          order = (await tx.query<OrderRow>("UPDATE orders SET payment_status='PAID', paid_at=now(), updated_at=now() WHERE id=$1 RETURNING *", [orderId])).rows[0];
          await logEvent(tx, orderId, 'PAYMENT_SUCCEEDED', null, { event_id: evt.id, amount });
        }
      } else {
        if (order.payment_status === 'PENDING') {
          order = (await tx.query<OrderRow>("UPDATE orders SET payment_status='FAILED', updated_at=now() WHERE id=$1 RETURNING *", [orderId])).rows[0];
          await logEvent(tx, orderId, 'PAYMENT_FAILED', null, { event_id: evt.id });
          outcome = 'payment_failed_recorded';
        } else outcome = 'ignored_not_pending';
      }
    }
    await tx.query('UPDATE payment_events SET outcome=$2 WHERE id=$1', [evt.id, outcome]);
    return { duplicate: false, outcome, order };
  });

  if (res.order && res.outcome === 'payment_recorded') {
    ctx.bus.publish(`order:${res.order.id}`, { type: 'payment', order_id: res.order.id, payment_status: res.order.payment_status, at: new Date().toISOString() });
    if (config.autoAcceptOnPayment && res.order.status === 'PLACED') {
      await transitionOrder(ctx, { id: res.order.restaurant_id, role: 'restaurant' }, res.order.id, 'ACCEPTED', 'auto-accepted on payment').catch(() => {});
    }
  }
  return {
    received: true, event_id: evt.id, duplicate: res.duplicate, outcome: res.outcome,
    order_id: res.order?.id ?? orderId ?? null, payment_status: res.order?.payment_status ?? null,
  };
}

export async function paymentRoutes(app: FastifyInstance, ctx: AppContext) {
  // Webhook needs the exact raw bytes for HMAC, so it lives in its own scope with a string body parser.
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 256 * 1024 }, (req: FastifyRequest, body: string | Buffer, done) => {
      req.rawBody = typeof body === 'string' ? body : body.toString('utf8');
      done(null, req.rawBody);
    });
    scope.post('/api/payments/webhook', {
      config: { rateLimit: false },
      schema: {
        tags: ['Payments'], summary: 'Payment provider webhook (HMAC-signed)',
        description: 'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Forged signature → 401 SIGNATURE_INVALID; stale timestamp (±300 s) → 400 SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE; byte-identical replay → 409 WEBHOOK_REPLAYED; same event id re-signed (provider retry) → 200 `duplicate: true`, processed once. Amount must equal the order `total`.',
        headers: { type: 'object', properties: { 'x-signature': { type: 'string' } } },
        body: { type: 'object', properties: { id: { type: 'string', example: 'evt_123' }, type: { type: 'string', example: 'payment.succeeded' }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } } } },
        response: errors(400, 401, 404, 409, 422),
      },
      validatorCompiler: () => () => true, // body is validated after the signature check
    }, async (req) => processWebhook(ctx, req.rawBody ?? '', req.headers['x-signature'] as string | undefined));
  });

  // Mock payment provider: a customer "pays", the provider signs and delivers the webhook to us.
  app.post<{ Params: { orderId: string }; Body: { outcome?: 'succeeded' | 'failed' } }>('/api/payments/mock/:orderId/pay', {
    preHandler: requireRole('customer', 'admin'),
    schema: { tags: ['Payments'], summary: 'Mock provider: pay for an order (delivers a signed webhook)', security: bearer, params: uuidParam('orderId'), body: { type: 'object', nullable: true, properties: { outcome: { type: 'string', enum: ['succeeded', 'failed'] } } } },
  }, async (req) => {
    const who = authenticate(req);
    const o = await getOrderRow(ctx.pool, req.params.orderId);
    if (who.role === 'customer' && o.customer_id !== who.id) throw forbidden('Not your order');
    const evt = { id: `evt_${crypto.randomUUID().replace(/-/g, '')}`, type: `payment.${req.body?.outcome ?? 'succeeded'}`, created: Math.floor(Date.now() / 1000), data: { order_id: o.id, amount: o.total, currency: o.currency } };
    const raw = JSON.stringify(evt);
    const res = await app.inject({ method: 'POST', url: '/api/payments/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-signature': sign(config.webhookSecret, raw) } });
    return { provider_event: evt, webhook_response: { status: res.statusCode, body: res.json() } };
  });
}
