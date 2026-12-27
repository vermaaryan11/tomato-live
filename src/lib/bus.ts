import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';

export type Handler = (msg: any) => void;

/**
 * Pub/sub for realtime fan-out. With Redis, events published by any instance reach
 * subscribers on every instance; without Redis it is an in-process emitter.
 */
export class Bus {
  private local = new EventEmitter();
  private refs = new Map<string, number>();
  constructor(private pub: Redis | null, private sub: Redis | null) {
    this.local.setMaxListeners(0);
    if (this.sub) {
      this.sub.on('message', (channel: string, raw: string) => {
        try { this.local.emit(channel, JSON.parse(raw)); } catch { /* ignore malformed */ }
      });
    }
  }

  publish(channel: string, msg: unknown): void {
    if (this.pub) this.pub.publish(channel, JSON.stringify(msg)).catch(() => {});
    else setImmediate(() => this.local.emit(channel, msg));
  }

  subscribe(channel: string, fn: Handler): () => void {
    this.local.on(channel, fn);
    const n = (this.refs.get(channel) ?? 0) + 1;
    this.refs.set(channel, n);
    if (n === 1 && this.sub) this.sub.subscribe(channel).catch(() => {});
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.local.off(channel, fn);
      const m = (this.refs.get(channel) ?? 1) - 1;
      if (m <= 0) {
        this.refs.delete(channel);
        if (this.sub) this.sub.unsubscribe(channel).catch(() => {});
      } else this.refs.set(channel, m);
    };
  }
}
