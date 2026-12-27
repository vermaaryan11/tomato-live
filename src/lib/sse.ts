import type { FastifyReply, FastifyRequest } from 'fastify';

/** Minimal SSE writer on the raw socket, with heartbeats and cleanup. */
export function openSse(req: FastifyRequest, reply: FastifyReply) {
  reply.hijack();
  const raw = reply.raw;
  raw.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': (req.headers.origin as string) ?? '*',
  });
  raw.write('retry: 3000\n\n');
  let seq = 0;
  let closed = false;
  const cleanups: (() => void)[] = [];
  const send = (event: string, data: unknown) => {
    if (closed) return;
    raw.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const hb = setInterval(() => { if (!closed) raw.write(`: heartbeat ${Date.now()}\n\n`); }, 15_000);
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(hb);
    cleanups.forEach((f) => { try { f(); } catch { /* noop */ } });
    try { raw.end(); } catch { /* noop */ }
  };
  req.raw.on('close', close);
  return { send, close, onClose: (f: () => void) => cleanups.push(f), get closed() { return closed; } };
}
