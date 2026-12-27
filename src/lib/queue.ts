import os from 'node:os';
import type pg from 'pg';
import type { Queryable } from '../db.js';

export interface Job { id: number; kind: string; payload: any; attempts: number; max_attempts: number }
export type JobHandler = (job: Job) => Promise<void>;
export interface EnqueueOpts { delayMs?: number; runAt?: Date; dedupeKey?: string; maxAttempts?: number }

/**
 * Durable Postgres job queue.
 *  - enqueue() takes any Queryable, so callers enqueue INSIDE their business transaction
 *    (transactional outbox: the order flips to READY and its dispatch job commit atomically).
 *  - workers claim with FOR UPDATE SKIP LOCKED, so N workers on M instances never double-process.
 *  - a crashed worker's lease (locked_until) expires and the job is retried.
 *  - dedupe_key coalesces duplicate pending jobs; it is cleared on claim so a job can re-enqueue itself.
 */
export class JobQueue {
  private handlers = new Map<string, JobHandler>();
  private running = 0;
  private stopped = true;
  private wake: (() => void) | null = null;
  private readonly workerId = `${os.hostname()}:${process.pid}`;
  public processed = 0;
  public failed = 0;

  // 0 = no idle poll: an empty queue sleeps until a local enqueue pokes it, so an idle deployment sends Postgres
  // nothing at all (Neon suspends after 5 idle minutes; even a 60 s poll would keep it awake 24/7).
  // Multi-instance deployments can set QUEUE_IDLE_POLL_MS as a safety net for jobs enqueued elsewhere.
  constructor(private pool: pg.Pool, private concurrency = 8, private idlePollMs = Number(process.env.QUEUE_IDLE_POLL_MS ?? 0)) {}
  /** ms timestamp of the last job/enqueue: lets periodic sweeps skip DB work when the system is idle */
  public lastActivity = Date.now();

  register(kind: string, h: JobHandler) { this.handlers.set(kind, h); }

  async enqueue(db: Queryable, kind: string, payload: unknown, o: EnqueueOpts = {}): Promise<void> {
    const runAt = o.runAt ?? new Date(Date.now() + (o.delayMs ?? 0));
    if (o.dedupeKey) {
      await db.query(
        `INSERT INTO jobs (kind, payload, dedupe_key, run_at, max_attempts) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL
         DO UPDATE SET run_at = LEAST(jobs.run_at, EXCLUDED.run_at)`,
        [kind, JSON.stringify(payload), o.dedupeKey, runAt, o.maxAttempts ?? 20],
      );
    } else {
      await db.query('INSERT INTO jobs (kind, payload, run_at, max_attempts) VALUES ($1,$2,$3,$4)', [kind, JSON.stringify(payload), runAt, o.maxAttempts ?? 20]);
    }
    this.lastActivity = Date.now();
    setImmediate(() => this.poke()); // re-evaluate the sleep deadline (due now, or earlier than the current wait)
  }

  /** Wake the local worker loop immediately (cuts latency to ~0 in the single-deployable case). */
  // Enqueues inside a business transaction poke before COMMIT; keep re-checking briefly so the job is seen as soon as it commits.
  private pokedAt = 0;
  poke() { this.pokedAt = Date.now(); this.wake?.(); }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.loop();
  }
  async stop() {
    this.stopped = true;
    this.poke();
    const t0 = Date.now();
    while (this.running > 0 && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
  }

  /**
   * Event-driven loop: claim due jobs; when none are due, sleep until the next scheduled run_at
   * (offer expiries, retry backoffs) or until poke() signals a fresh enqueue. When the queue is empty
   * the worker issues no queries at all (lets serverless Postgres scale to zero). Every instance pokes its own
   * worker on enqueue; set QUEUE_IDLE_POLL_MS for a safety poll when several instances share the queue.
   */
  private async loop() {
    while (!this.stopped) {
      const free = this.concurrency - this.running;
      let claimed: Job[] = [];
      let waitMs = 200;
      if (free > 0) {
        try {
          claimed = await this.claim(free);
          if (claimed.length === 0 && this.running === 0) {
            const next = await this.pool.query<{ ms: number | null }>('SELECT (EXTRACT(EPOCH FROM (min(run_at) - now())) * 1000)::int AS ms FROM jobs WHERE NOT dead');
            const ms = next.rows[0]?.ms;
            const cap = this.idlePollMs > 0 ? this.idlePollMs : 2 ** 31 - 1; // setTimeout's max (~24.8 days)
            waitMs = ms == null ? cap : Math.max(20, Math.min(ms, cap));
            if (Date.now() - this.pokedAt < 2000) waitMs = Math.min(waitMs, 50);
          }
        } catch (e: any) { console.error('[queue] claim failed', e.message); waitMs = 1000; }
      }
      for (const j of claimed) void this.run(j);
      if (claimed.length === 0 || this.running >= this.concurrency) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { this.wake = null; resolve(); }, waitMs);
          this.wake = () => { this.wake = null; clearTimeout(t); resolve(); };
        });
      }
    }
  }

  private async claim(n: number): Promise<Job[]> {
    const r = await this.pool.query(
      `UPDATE jobs SET locked_by=$1, locked_until=now() + interval '60 seconds', attempts=attempts+1, dedupe_key=NULL
       WHERE id IN (
         SELECT id FROM jobs
         WHERE NOT dead AND run_at <= now() AND (locked_until IS NULL OR locked_until < now())
         ORDER BY run_at LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING id, kind, payload, attempts, max_attempts`,
      [this.workerId, n],
    );
    return r.rows;
  }

  private async run(job: Job) {
    this.running++;
    this.lastActivity = Date.now();
    try {
      const h = this.handlers.get(job.kind);
      if (!h) throw new Error(`no handler for job kind ${job.kind}`);
      await h(job);
      await this.pool.query('DELETE FROM jobs WHERE id=$1', [job.id]);
      this.processed++;
    } catch (e: any) {
      this.failed++;
      const backoffMs = Math.min(30_000, 250 * 2 ** Math.min(job.attempts, 7));
      const dead = job.attempts >= job.max_attempts;
      console.error(`[queue] job ${job.kind}#${job.id} attempt ${job.attempts} failed: ${e?.message}${dead ? ' (dead-lettered)' : ''}`);
      await this.pool
        .query(`UPDATE jobs SET locked_until=NULL, locked_by=NULL, last_error=$2, dead=$3, run_at=now() + ($4 || ' milliseconds')::interval WHERE id=$1`, [job.id, String(e?.message ?? e).slice(0, 500), dead, String(backoffMs)])
        .catch(() => {});
    } finally {
      this.running--;
      if (this.running < this.concurrency) this.poke();
    }
  }
}
