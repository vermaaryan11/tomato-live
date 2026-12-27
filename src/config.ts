import 'node:process';

function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env ${name} must be a number`);
  return n;
}
function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export const config = {
  env: process.env.NODE_ENV ?? 'development',
  port: num('PORT', 3000),
  host: process.env.HOST ?? '0.0.0.0',
  publicUrl: process.env.PUBLIC_URL ?? '',
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5433/tomato',
  databaseSsl: bool('DATABASE_SSL', /sslmode=require|neon\.tech|render\.com|supabase/.test(process.env.DATABASE_URL ?? '')),
  dbPoolSize: num('DB_POOL_SIZE', 20),
  redisUrl: process.env.REDIS_URL ?? '',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-only-insecure-secret-change-me',
  jwtTtl: process.env.JWT_TTL ?? '30d',
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
  evalEnabled: bool('EVAL_ENABLED', false),
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? '',
  anthropicModel: process.env.ANTHROPIC_MODEL ?? 'claude-haiku-4-5',
  // dispatch
  offerTtlSec: num('OFFER_TTL_SEC', 30),
  dispatchRadiiKm: (process.env.DISPATCH_RADII_KM ?? '3,5,8,12').split(',').map(Number),
  riderOfflineSec: num('RIDER_OFFLINE_SEC', 60),
  workerConcurrency: num('WORKER_CONCURRENCY', 8),
  runWorkers: bool('RUN_WORKERS', true),
  batchingEnabled: bool('BATCHING_ENABLED', true),
  // ETA model
  defaultSpeedMps: num('DEFAULT_SPEED_MPS', 5.5), // ~20 km/h city riding
  roadFactor: num('ROAD_FACTOR', 1.3), // haversine -> road distance
  prepMinutes: num('PREP_MINUTES', 15),
  // rate limiting
  rateLimitPerMin: num('RATE_LIMIT_PER_MIN', 600),
  adminEmail: process.env.ADMIN_EMAIL ?? 'admin@tomato.dev',
  adminPassword: process.env.ADMIN_PASSWORD ?? 'admin123',
  seedDemo: bool('SEED_DEMO', true),
  autoAcceptOnPayment: bool('AUTO_ACCEPT_ON_PAYMENT', false),
};
export type Config = typeof config;
