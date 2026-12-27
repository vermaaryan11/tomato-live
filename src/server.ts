import { config } from './config.js';
import { createContext, closeContext, type AppContext } from './context.js';
import { migrate } from './db.js';
import { buildApp } from './app.js';
import { registerDispatchJobs, sweep } from './modules/dispatch/dispatcher.js';
import { seedUsers } from './modules/auth/routes.js';

export function startWorkers(ctx: AppContext) {
  registerDispatchJobs(ctx);
  ctx.queue.start();
  let running = false;
  const t = setInterval(async () => {
    if (running) return;
    running = true;
    try { await sweep(ctx); } catch (e: any) { console.error('[sweeper]', e.message); } finally { running = false; }
  }, 3000);
  return () => clearInterval(t);
}

async function main() {
  const ctx = createContext();
  await migrate(ctx.pool);
  await seedUsers(ctx);
  const app = await buildApp(ctx);
  const stopSweeper = config.runWorkers ? startWorkers(ctx) : () => {};
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Tomato Live up on :${config.port} — docs at /docs — location store: ${ctx.redis ? 'redis' : 'memory'} — eval hooks: ${config.evalEnabled}`);
  const shutdown = async (sig: string) => {
    app.log.info(`${sig} received, draining`);
    stopSweeper();
    await app.close().catch(() => {});
    await closeContext(ctx);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (process.argv[1] && /server\.(ts|js)$/.test(process.argv[1])) {
  main().catch((e) => { console.error('fatal', e); process.exit(1); });
}
