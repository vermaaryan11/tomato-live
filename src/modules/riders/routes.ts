import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../../context.js';
import { authenticate, requireRole, type Principal } from '../../lib/auth.js';
import { forbidden } from '../../lib/errors.js';
import { openSse } from '../../lib/sse.js';
import { bearer, errors, uuidParam } from '../../schemas.js';
import { acceptOffer, listOffers, rejectOffer } from '../dispatch/dispatcher.js';
import { serializeOrder } from '../orders/service.js';
import { assertRiderExists, ingestPing, riderStatus } from './service.js';

function assertSelf(who: Principal, riderId: string) {
  if (who.role === 'admin') return;
  if (who.role !== 'rider' || who.id !== riderId) throw forbidden('Riders can only act as themselves');
}

export async function riderRoutes(app: FastifyInstance, ctx: AppContext) {
  app.post<{ Params: { id: string } }>('/api/riders/:id/location', {
    preHandler: requireRole('rider', 'admin'),
    schema: {
      tags: ['Riders'], summary: 'Location ping (every ~5 s)', security: bearer, params: uuidParam('id'),
      description: 'Writes go to Redis only (GEOADD + last-seen ZSET + hash in one Lua call). Riders silent for 60 s are swept offline. Accepts `lat`/`lng` (or `latitude`/`longitude`), optional `heading` (deg) and `speed` (m/s).',
      body: { type: 'object', additionalProperties: true, properties: { lat: { type: 'number', example: 12.9716 }, lng: { type: 'number', example: 77.5946 }, heading: { type: 'number' }, speed: { type: 'number' } } },
      response: errors(400, 401, 403, 404),
    },
  }, async (req) => {
    const who = authenticate(req);
    assertSelf(who, req.params.id);
    if (who.role === 'admin') await assertRiderExists(ctx, req.params.id);
    return ingestPing(ctx, req.params.id, req.body);
  });

  app.get<{ Params: { id: string } }>('/api/riders/:id', {
    preHandler: requireRole(),
    schema: { tags: ['Riders'], summary: 'Rider status: online/offline, last ping, load', security: bearer, params: uuidParam('id') },
  }, async (req) => {
    const who = authenticate(req);
    if (who.role === 'rider') assertSelf(who, req.params.id);
    await assertRiderExists(ctx, req.params.id);
    return riderStatus(ctx, req.params.id);
  });

  app.get<{ Params: { id: string } }>('/api/riders/:id/offers', {
    preHandler: requireRole('rider', 'admin'),
    schema: {
      tags: ['Riders'], summary: 'Live (pending, unexpired) offers for this rider', security: bearer, params: uuidParam('id'),
      response: { 200: { type: 'object', properties: { offers: { type: 'array', items: { type: 'object', properties: { offer_id: { type: 'string' }, order_id: { type: 'string' }, expires_at: { type: 'string' }, expires_in_ms: { type: 'integer' }, distance_m: { type: 'integer' }, batched: { type: 'boolean' } } } } } }, ...errors(401, 403) },
    },
  }, async (req) => {
    const who = authenticate(req);
    assertSelf(who, req.params.id);
    return { offers: await listOffers(ctx, req.params.id) };
  });

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/accept', {
    preHandler: requireRole('rider', 'admin'),
    schema: {
      tags: ['Riders'], summary: 'Accept an offer (must be within 30 s)', security: bearer, params: uuidParam('id', 'offerId'),
      description: '200 on success (idempotent for the same rider). 409 OFFER_EXPIRED if accepted after the 30 s window (decided by the DB clock, the order has moved to the next rider). 409 OFFER_NO_LONGER_AVAILABLE if the order was cancelled.',
      response: errors(401, 403, 404, 409),
    },
  }, async (req) => {
    const who = authenticate(req);
    assertSelf(who, req.params.id);
    const r = await acceptOffer(ctx, who, req.params.id, req.params.offerId);
    return { ...r, order: serializeOrder(r.order) };
  });

  app.post<{ Params: { id: string; offerId: string } }>('/api/riders/:id/offers/:offerId/reject', {
    preHandler: requireRole('rider', 'admin'),
    schema: { tags: ['Riders'], summary: 'Decline an offer (order moves to the next rider immediately)', security: bearer, params: uuidParam('id', 'offerId'), response: errors(401, 403, 404, 409) },
  }, async (req) => {
    const who = authenticate(req);
    assertSelf(who, req.params.id);
    return rejectOffer(ctx, who, req.params.id, req.params.offerId);
  });

  app.get<{ Params: { id: string } }>('/api/riders/:id/stream', {
    schema: { tags: ['Riders'], summary: 'Push channel for riders (SSE): offer, offer_expired, offer_cancelled', security: bearer, params: uuidParam('id'), querystring: { type: 'object', properties: { token: { type: 'string' } } } },
  }, async (req, reply) => {
    const who = authenticate(req);
    assertSelf(who, req.params.id);
    const sse = openSse(req, reply);
    sse.onClose(ctx.bus.subscribe(`rider:${req.params.id}`, (m) => sse.send(m.type ?? 'message', m)));
    sse.send('offers', { offers: await listOffers(ctx, req.params.id) });
  });
}
