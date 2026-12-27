import type pg from 'pg';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import { createPool } from './db.js';
import { createRedis } from './lib/redis.js';
import { Bus } from './lib/bus.js';
import { JobQueue } from './lib/queue.js';
import { MemoryLocationStore, RedisLocationStore, type LocationStore } from './lib/locationStore.js';
import { MemorySnapshots, RedisSnapshots, type SnapshotStore } from './lib/snapshots.js';

/** Everything a module needs, created once per process. */
export interface AppContext {
  pool: pg.Pool;
  redis: Redis | null;
  redisSub: Redis | null;
  bus: Bus;
  loc: LocationStore;
  snaps: SnapshotStore;
  queue: JobQueue;
}

export function createContext(databaseUrl = config.databaseUrl): AppContext {
  const pool = createPool(databaseUrl);
  const redis = createRedis('main');
  const redisSub = createRedis('sub');
  const offlineMs = config.riderOfflineSec * 1000;
  return {
    pool,
    redis,
    redisSub,
    bus: new Bus(redis, redisSub),
    loc: redis ? new RedisLocationStore(redis, offlineMs) : new MemoryLocationStore(offlineMs),
    snaps: redis ? new RedisSnapshots(redis) : new MemorySnapshots(),
    queue: new JobQueue(pool, config.workerConcurrency),
  };
}

export async function closeContext(ctx: AppContext) {
  await ctx.queue.stop();
  await ctx.pool.end().catch(() => {});
  ctx.redis?.disconnect();
  ctx.redisSub?.disconnect();
}
