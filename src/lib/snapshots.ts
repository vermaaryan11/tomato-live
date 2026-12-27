import type { Redis } from 'ioredis';

/**
 * Small cache of the data needed to compute an ETA for an active order (status, pickup, dropoff, times).
 * Lets the 5-second location ping path fan out to trackers without querying Postgres.
 * Written through on every status change / assignment; falls back to Postgres on miss.
 */
export interface OrderSnapshot {
  id: string; status: string; rider_id: string | null;
  pickup: { lat: number; lng: number }; dropoff: { lat: number; lng: number };
  created_at: string; accepted_at: string | null; ready_at: string | null; promised_at: string;
}
export interface SnapshotStore {
  put(s: OrderSnapshot): Promise<void>;
  getMany(ids: string[]): Promise<(OrderSnapshot | null)[]>;
  del(id: string): Promise<void>;
}
export class RedisSnapshots implements SnapshotStore {
  constructor(private r: Redis) {}
  async put(s: OrderSnapshot) { await this.r.set(`snap:${s.id}`, JSON.stringify(s), 'EX', 6 * 3600); }
  async getMany(ids: string[]) {
    if (!ids.length) return [];
    const v = await this.r.mget(ids.map((i) => `snap:${i}`));
    return v.map((x) => (x ? (JSON.parse(x) as OrderSnapshot) : null));
  }
  async del(id: string) { await this.r.del(`snap:${id}`); }
}
export class MemorySnapshots implements SnapshotStore {
  private m = new Map<string, OrderSnapshot>();
  async put(s: OrderSnapshot) { this.m.set(s.id, s); }
  async getMany(ids: string[]) { return ids.map((i) => this.m.get(i) ?? null); }
  async del(id: string) { this.m.delete(id); }
}
