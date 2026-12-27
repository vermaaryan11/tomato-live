/**
 * G2 simulator CLI.
 *   npx tsx scripts/simulate.ts                       # 100 riders, 200 orders over 120 s against localhost:3000
 *   BASE_URL=https://... ORDERS=300 DURATION=120 npx tsx scripts/simulate.ts
 */
import { runSimulation } from '../src/sim/simulator.js';

const env = (k: string, d: number) => (process.env[k] ? Number(process.env[k]) : d);
const summary = await runSimulation({
  baseUrl: process.env.BASE_URL ?? 'http://localhost:3000',
  riders: env('RIDERS', 100), restaurants: env('RESTAURANTS', 20), customers: env('CUSTOMERS', 60),
  orders: env('ORDERS', 200), durationSec: env('DURATION', 120), maxRuntimeSec: env('MAX_RUNTIME', 420),
  ignoreRate: env('IGNORE_RATE', 0.08), rejectRate: env('REJECT_RATE', 0.04), riderSpeedMps: env('SPEED', 12),
  adminPassword: process.env.ADMIN_PASSWORD, webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET,
});
process.exit(summary.audit_ok === false ? 1 : 0);
