import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { isValidLatLng } from '../../lib/geo.js';
import type { RiderLocation } from '../../lib/locationStore.js';
import { computeEta } from '../tracking/eta.js';
import { snapshotOf, type OrderRow } from '../orders/service.js';

export function parseLocation(body: any) {
  if (!body || typeof body !== 'object') throw badRequest('VALIDATION_ERROR', 'JSON body with lat and lng required');
  const src = body.location && typeof body.location === 'object' ? body.location : body;
  const p = { lat: Number(src.lat ?? src.latitude), lng: Number(src.lng ?? src.lon ?? src.longitude) };
  if (src.lat === undefined && src.latitude === undefined) throw badRequest('VALIDATION_ERROR', 'lat is required', { field: 'lat' });
  if (!isValidLatLng(p)) throw badRequest('VALIDATION_ERROR', 'lat must be -90..90 and lng -180..180', { received: { lat: src.lat, lng: src.lng } });
  const num = (v: any) => (v === undefined || v === null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : NaN);
  const heading = num(src.heading ?? src.bearing);
  const speed = num(src.speed ?? src.speed_mps);
  if (Number.isNaN(heading) || (heading != null && (heading < 0 || heading > 360))) throw badRequest('VALIDATION_ERROR', 'heading must be 0..360', { field: 'heading' });
  if (Number.isNaN(speed) || (speed != null && (speed < 0 || speed > 60))) throw badRequest('VALIDATION_ERROR', 'speed must be 0..60 m/s', { field: 'speed' });
  return { ...p, heading, speed };
}

/**
 * Hot path, ~1 call per rider per 5 s. Postgres is NOT touched:
 * one Redis Lua call (GEOADD + ZADD + HSET) and, only for riders carrying orders, a snapshot MGET + PUBLISH.
 */
export async function ingestPing(ctx: AppContext, riderId: string, body: any) {
  const p = parseLocation(body);
  const now = Date.now();
  const res = await ctx.loc.ping(riderId, p, now);
  if (res.cameOnline) ctx.bus.publish('ops', { type: 'rider_online', rider_id: riderId });
  ctx.bus.publish('ops', { type: 'rider', rider_id: riderId, lat: p.lat, lng: p.lng, heading: p.heading, ts: now });
  void fanOutToTrackers(ctx, res.location).catch((e) => console.error('[tracking] fan-out failed', e.message));
  return { rider_id: riderId, online: true, came_online: res.cameOnline, recorded_at: new Date(now).toISOString(), speed_mps: res.location.speedMps != null ? Math.round(res.location.speedMps * 10) / 10 : null };
}

export async function fanOutToTrackers(ctx: AppContext, loc: RiderLocation) {
  const orderIds = await ctx.loc.orders(loc.riderId);
  if (!orderIds.length) return;
  const snaps = await ctx.snaps.getMany(orderIds);
  for (let i = 0; i < orderIds.length; i++) {
    let s = snaps[i];
    if (!s) {
      const r = await ctx.pool.query<OrderRow>('SELECT * FROM orders WHERE id=$1', [orderIds[i]]);
      if (!r.rowCount) { await ctx.loc.removeOrder(loc.riderId, orderIds[i]); continue; }
      s = snapshotOf(r.rows[0]);
      await ctx.snaps.put(s);
    }
    if (s.status === 'DELIVERED' || s.status === 'CANCELLED' || s.rider_id !== loc.riderId) { await ctx.loc.removeOrder(loc.riderId, s.id); continue; }
    const eta = computeEta({ ...s }, loc, loc.ts);
    ctx.bus.publish(`order:${s.id}`, {
      type: 'location', order_id: s.id, status: s.status,
      rider: { id: loc.riderId, lat: loc.lat, lng: loc.lng, heading: loc.heading, speed_mps: loc.speedMps, updated_at: new Date(loc.ts).toISOString() },
      eta,
    });
  }
}

export async function riderStatus(ctx: AppContext, riderId: string) {
  const r = await ctx.pool.query('SELECT r.id, u.name, r.capacity, r.active_orders, r.pending_offers FROM riders r JOIN users u ON u.id=r.id WHERE r.id=$1', [riderId]);
  if (!r.rowCount) throw notFound('Rider');
  const [loc] = await ctx.loc.getMany([riderId]);
  const [seen] = await ctx.loc.lastSeen([riderId]);
  const online = seen != null && Date.now() - seen <= config.riderOfflineSec * 1000;
  const row = r.rows[0];
  return {
    id: row.id, name: row.name, status: online ? 'online' : 'offline', online,
    last_seen_at: loc ? new Date(loc.ts).toISOString() : null,
    seconds_since_last_ping: loc ? Math.round((Date.now() - loc.ts) / 1000) : null,
    location: loc ? { lat: loc.lat, lng: loc.lng, heading: loc.heading, speed_mps: loc.speedMps } : null,
    capacity: row.capacity, active_orders: row.active_orders, pending_offers: row.pending_offers,
    available_capacity: row.capacity - row.active_orders - row.pending_offers,
  };
}

export async function assertRiderExists(ctx: AppContext, riderId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(riderId)) throw notFound('Rider');
  const r = await ctx.pool.query('SELECT 1 FROM riders WHERE id=$1', [riderId]);
  if (!r.rowCount) throw notFound('Rider');
}
