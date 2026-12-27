// Test bootstrap: point at the test database BEFORE any app module reads config.
process.env.DATABASE_URL ??= process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5433/tomato_test';
process.env.NODE_ENV = 'test';
process.env.EVAL_ENABLED = 'true';
process.env.SEED_DEMO = 'false';
delete process.env.ANTHROPIC_API_KEY;

export async function setup() {
  const { createContext } = await import('../src/context.js');
  const { migrate } = await import('../src/db.js');
  const { buildApp } = await import('../src/app.js');
  const { registerDispatchJobs } = await import('../src/modules/dispatch/dispatcher.js');
  const ctx = createContext(process.env.DATABASE_URL!);
  await migrate(ctx.pool);
  await ctx.pool.query('TRUNCATE order_events, offers, payment_events, jobs, orders, riders, users CASCADE');
  registerDispatchJobs(ctx);
  const app = await buildApp(ctx, { logger: false });
  await app.ready();
  return { ctx, app };
}

export const near = { lat: 12.9716, lng: 77.5946 };
