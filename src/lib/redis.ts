import { Redis } from 'ioredis';
import { config } from '../config.js';

export function createRedis(name: string): Redis | null {
  if (!config.redisUrl) return null;
  const r = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 3,
    enableAutoPipelining: true, // coalesces concurrent location writes into fewer round trips
    connectionName: `tomato-${name}`,
    tls: config.redisUrl.startsWith('rediss://') ? {} : undefined,
  });
  r.on('error', (e) => console.error(`[redis:${name}]`, e.message));
  return r;
}
