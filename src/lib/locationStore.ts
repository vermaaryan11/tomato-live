import type { Redis } from 'ioredis';
import { haversine, type LatLng } from './geo.js';

export interface RiderLocation extends LatLng {
  riderId: string;
  ts: number;          // ms epoch of the ping
  heading: number | null;
  speedMps: number | null; // smoothed observed speed
}
export interface Nearby { riderId: string; distanceM: number }
export interface PingResult { cameOnline: boolean; location: RiderLocation }

/**
 * Rider location store. Hot path (one write per rider every 5s) never touches Postgres.
 *  - geo:riders    GEO set of ONLINE riders   -> GEOSEARCH nearest-rider queries
 *  - seen:riders   ZSET riderId -> last ping   -> offline sweep is one ZRANGEBYSCORE
 *  - rider:{id}    HASH last position/speed/heading
 *  - rider:{id}:orders  SET of active order ids (fan-out of pings to trackers)
 */
export interface LocationStore {
  ping(riderId: string, p: LatLng & { heading?: number | null; speed?: number | null }, ts: number): Promise<PingResult>;
  get(riderId: string): Promise<RiderLocation | null>;
  getMany(ids: string[]): Promise<(RiderLocation | null)[]>;
  nearby(center: LatLng, radiusKm: number, limit: number): Promise<Nearby[]>;
  countNearby(center: LatLng, radiusKm: number): Promise<number>;
  lastSeen(ids: string[]): Promise<(number | null)[]>;
  /** Remove riders silent since before cutoff from the online set; returns their ids. */
  sweepOffline(cutoffTs: number): Promise<string[]>;
  onlineAll(): Promise<RiderLocation[]>;
  addOrder(riderId: string, orderId: string): Promise<void>;
  removeOrder(riderId: string, orderId: string): Promise<void>;
  orders(riderId: string): Promise<string[]>;
}

const EWMA = 0.4;
function smoothSpeed(prev: { lat: number; lng: number; ts: number; spd: number | null } | null, p: LatLng & { speed?: number | null }, ts: number): number | null {
  let observed: number | null = p.speed != null && Number.isFinite(p.speed) ? p.speed : null;
  if (observed == null && prev && ts > prev.ts) {
    const dt = (ts - prev.ts) / 1000;
    if (dt >= 1 && dt <= 120) observed = haversine(prev, p) / dt;
  }
  if (observed == null) return prev?.spd ?? null;
  observed = Math.min(Math.max(observed, 0), 25); // clamp GPS noise (25 m/s = 90 km/h)
  return prev?.spd != null ? EWMA * observed + (1 - EWMA) * prev.spd : observed;
}

const PING_LUA = `
local prev = redis.call('HMGET', KEYS[1], 'lat', 'lng', 'ts', 'spd')
local last = redis.call('ZSCORE', KEYS[3], ARGV[5])
redis.call('HSET', KEYS[1], 'lat', ARGV[1], 'lng', ARGV[2], 'ts', ARGV[3], 'hdg', ARGV[4])
redis.call('EXPIRE', KEYS[1], 86400)
redis.call('GEOADD', KEYS[2], ARGV[2], ARGV[1], ARGV[5])
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[5])
return {prev[1] or '', prev[2] or '', prev[3] or '', prev[4] or '', last or ''}
`;

export class RedisLocationStore implements LocationStore {
  constructor(private r: Redis, private offlineMs: number) {
    r.defineCommand('tomatoPing', { numberOfKeys: 3, lua: PING_LUA });
  }
  async ping(riderId: string, p: LatLng & { heading?: number | null; speed?: number | null }, ts: number): Promise<PingResult> {
    const res = (await (this.r as any).tomatoPing(`rider:${riderId}`, 'geo:riders', 'seen:riders', p.lat, p.lng, ts, p.heading ?? '', riderId)) as string[];
    const prev = res[0] !== '' ? { lat: +res[0], lng: +res[1], ts: +res[2], spd: res[3] !== '' ? +res[3] : null } : null;
    const spd = smoothSpeed(prev, p, ts);
    if (spd != null) this.r.hset(`rider:${riderId}`, 'spd', spd.toFixed(2)).catch(() => {});
    const cameOnline = res[4] === '' || ts - Number(res[4]) > this.offlineMs;
    return { cameOnline, location: { riderId, lat: p.lat, lng: p.lng, ts, heading: p.heading ?? null, speedMps: spd } };
  }
  private parse(riderId: string, h: Record<string, string>): RiderLocation | null {
    if (!h || h.lat === undefined) return null;
    return { riderId, lat: +h.lat, lng: +h.lng, ts: +h.ts, heading: h.hdg ? +h.hdg : null, speedMps: h.spd ? +h.spd : null };
  }
  async get(riderId: string) { return this.parse(riderId, await this.r.hgetall(`rider:${riderId}`)); }
  async getMany(ids: string[]) {
    if (!ids.length) return [];
    const p = this.r.pipeline();
    ids.forEach((id) => p.hgetall(`rider:${id}`));
    const out = (await p.exec()) ?? [];
    return out.map(([, h], i) => this.parse(ids[i], h as Record<string, string>));
  }
  async nearby(c: LatLng, radiusKm: number, limit: number): Promise<Nearby[]> {
    const res = (await this.r.call('GEOSEARCH', 'geo:riders', 'FROMLONLAT', c.lng, c.lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', limit, 'WITHDIST')) as [string, string][];
    return res.map(([id, d]) => ({ riderId: id, distanceM: Math.round(Number(d) * 1000) }));
  }
  async countNearby(c: LatLng, radiusKm: number) { return (await this.nearby(c, radiusKm, 1000)).length; }
  async lastSeen(ids: string[]) {
    if (!ids.length) return [];
    const r = (await this.r.call('ZMSCORE', 'seen:riders', ...ids)) as (string | null)[];
    return r.map((v) => (v == null ? null : Number(v)));
  }
  async sweepOffline(cutoffTs: number) {
    const ids = await this.r.zrangebyscore('seen:riders', '-inf', cutoffTs);
    if (ids.length) await this.r.multi().zrem('geo:riders', ...ids).zrem('seen:riders', ...ids).exec();
    return ids;
  }
  async onlineAll() {
    const ids = await this.r.zrange('seen:riders', 0, -1);
    return (await this.getMany(ids)).filter((x): x is RiderLocation => !!x);
  }
  async addOrder(riderId: string, orderId: string) { await this.r.sadd(`rider:${riderId}:orders`, orderId); }
  async removeOrder(riderId: string, orderId: string) { await this.r.srem(`rider:${riderId}:orders`, orderId); }
  async orders(riderId: string) { return this.r.smembers(`rider:${riderId}:orders`); }
}

/** Single-process fallback used when REDIS_URL is not configured (local dev / tests). */
export class MemoryLocationStore implements LocationStore {
  private pos = new Map<string, RiderLocation>();
  private online = new Set<string>();
  private riderOrders = new Map<string, Set<string>>();
  constructor(private offlineMs: number) {}
  async ping(riderId: string, p: LatLng & { heading?: number | null; speed?: number | null }, ts: number): Promise<PingResult> {
    const prev = this.pos.get(riderId);
    const spd = smoothSpeed(prev ? { lat: prev.lat, lng: prev.lng, ts: prev.ts, spd: prev.speedMps } : null, p, ts);
    const cameOnline = !this.online.has(riderId) || !prev || ts - prev.ts > this.offlineMs;
    const loc: RiderLocation = { riderId, lat: p.lat, lng: p.lng, ts, heading: p.heading ?? null, speedMps: spd };
    this.pos.set(riderId, loc);
    this.online.add(riderId);
    return { cameOnline, location: loc };
  }
  async get(id: string) { return this.pos.get(id) ?? null; }
  async getMany(ids: string[]) { return ids.map((id) => this.pos.get(id) ?? null); }
  async nearby(c: LatLng, radiusKm: number, limit: number) {
    const out: Nearby[] = [];
    for (const id of this.online) {
      const p = this.pos.get(id)!;
      const d = haversine(c, p);
      if (d <= radiusKm * 1000) out.push({ riderId: id, distanceM: Math.round(d) });
    }
    return out.sort((a, b) => a.distanceM - b.distanceM).slice(0, limit);
  }
  async countNearby(c: LatLng, radiusKm: number) { return (await this.nearby(c, radiusKm, 100000)).length; }
  async lastSeen(ids: string[]) { return ids.map((id) => (this.online.has(id) ? this.pos.get(id)?.ts ?? null : null)); }
  async sweepOffline(cutoffTs: number) {
    const gone: string[] = [];
    for (const id of this.online) if ((this.pos.get(id)?.ts ?? 0) <= cutoffTs) gone.push(id);
    gone.forEach((id) => this.online.delete(id));
    return gone;
  }
  async onlineAll() { return [...this.online].map((id) => this.pos.get(id)!).filter(Boolean); }
  async addOrder(r: string, o: string) { if (!this.riderOrders.has(r)) this.riderOrders.set(r, new Set()); this.riderOrders.get(r)!.add(o); }
  async removeOrder(r: string, o: string) { this.riderOrders.get(r)?.delete(o); }
  async orders(r: string) { return [...(this.riderOrders.get(r) ?? [])]; }
}
