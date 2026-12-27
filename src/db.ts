import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';

// numeric -> JS number (money fits comfortably in a double at 2dp), bigint -> number
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)) as any);
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)) as any);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(url = config.databaseUrl): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: config.dbPoolSize,
    ssl: config.databaseSsl ? { rejectUnauthorized: false } : undefined,
    idleTimeoutMillis: 30_000,
  });
  pool.on('error', (err) => console.error('[db] idle client error', err.message));
  return pool;
}

/** Run fn inside a transaction; rolls back on throw. */
export async function withTx<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const res = await fn(client);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const here = path.dirname(fileURLToPath(import.meta.url));
function migrationsDir(): string {
  for (const p of [path.resolve(here, '../migrations'), path.resolve(here, '../../migrations'), path.resolve(process.cwd(), 'migrations')]) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('migrations directory not found');
}

/** Idempotent, advisory-locked migrations (safe when several instances boot at once). */
export async function migrate(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const dir = migrationsDir();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      const done = await client.query('SELECT 1 FROM schema_migrations WHERE name=$1', [f]);
      if (done.rowCount) continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
      await client.query('COMMIT');
      console.log(`[db] applied migration ${f}`);
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    client.release();
  }
}

/** withTx + automatic retry when Postgres aborts us as a deadlock victim (40P01) or serialization failure (40001). */
export async function txRetry<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await withTx(pool, fn);
    } catch (e: any) {
      if ((e?.code === '40P01' || e?.code === '40001') && i < attempts) {
        await new Promise((r) => setTimeout(r, 5 + Math.random() * 20 * i));
        continue;
      }
      throw e;
    }
  }
}
