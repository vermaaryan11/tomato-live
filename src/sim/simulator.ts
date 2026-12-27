/**
 * Traffic simulator: N moving riders, M restaurants, K customers, X orders over T seconds, entirely over the public HTTP API.
 * Riders ping every 5 s while moving, poll offers, sometimes ignore (-> 30 s timeout) or decline them, ride to the
 * restaurant, pick up, ride to the customer, deliver. Orders are paid through signed webhooks; restaurants accept and
 * mark READY after a simulated prep time. Ends with metrics + the invariant audit.
 */
import crypto from 'node:crypto';
import { haversine, randomNear, stepToward, type LatLng } from '../lib/geo.js';

export interface SimOptions {
  baseUrl: string;
  riders?: number; restaurants?: number; customers?: number; orders?: number; durationSec?: number;
  near?: LatLng; riderCapacity?: number;
  ignoreRate?: number; rejectRate?: number; riderSpeedMps?: number; prepSec?: [number, number];
  webhookSecret?: string; adminEmail?: string; adminPassword?: string;
  maxRuntimeSec?: number;
  log?: (msg: string) => void;
  signal?: { stop: boolean };
}

interface Task { orderId: string; pickup: LatLng; dropoff: LatLng; phase: 'to_pickup' | 'to_dropoff' }
interface SimRider { id: string; token: string; pos: LatLng; tasks: Task[]; busyOffers: Set<string> }

export async function runSimulation(o: SimOptions) {
  const base = o.baseUrl.replace(/\/$/, '');
  const log = o.log ?? ((m: string) => console.log(m));
  const near = o.near ?? { lat: 12.9716, lng: 77.5946 };
  const N = { riders: o.riders ?? 100, restaurants: o.restaurants ?? 20, customers: o.customers ?? 60, orders: o.orders ?? 200 };
  const duration = o.durationSec ?? 120;
  const speed = o.riderSpeedMps ?? 12; // faster than real life so a run completes in minutes
  const secret = o.webhookSecret ?? 'whsec_aiopen_r2_test';
  const stop = o.signal ?? { stop: false };
  const stats = { created: 0, paid: 0, ready: 0, accepted_offers: 0, ignored_offers: 0, rejected_offers: 0, late_accepts_refused: 0, picked_up: 0, delivered: 0, errors: 0, pings: 0 };
  const errSamples: string[] = [];

  async function api(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    try {
      const res = await fetch(base + path, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      const json: any = await res.json().catch(() => ({}));
      if (res.status >= 500 || res.status === 429) { stats.errors++; if (errSamples.length < 5) errSamples.push(`${method} ${path} -> ${res.status} ${JSON.stringify(json).slice(0, 160)}`); }
      return { status: res.status, json };
    } catch (e: any) {
      stats.errors++; if (errSamples.length < 5) errSamples.push(`${method} ${path} -> ${e.message}`);
      return { status: 0, json: {} as any };
    }
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);

  log(`[sim] creating ${N.riders} riders, ${N.restaurants} restaurants, ${N.customers} customers near ${near.lat},${near.lng}`);
  const actors = await api('POST', '/api/eval/actors', undefined, { riders: N.riders, restaurants: N.restaurants, customers: N.customers, near, rider_capacity: o.riderCapacity ?? 2 });
  if (actors.status >= 300) throw new Error(`eval/actors failed: ${actors.status} ${JSON.stringify(actors.json)}`);
  const riders: SimRider[] = actors.json.riders.map((r: any) => ({ id: r.id, token: r.token, pos: randomNear(near, 2500), tasks: [], busyOffers: new Set() }));
  const restaurants: { id: string; token: string }[] = actors.json.restaurants;
  const customers: { id: string; token: string }[] = actors.json.customers;
  const t0 = Date.now();
  const deadline = t0 + (o.maxRuntimeSec ?? duration + 240) * 1000;
  const orderIds: string[] = [];
  const done = () => stop.stop || Date.now() > deadline || (orderIds.length === N.orders && stats.delivered >= N.orders);

  // ---- riders ----
  async function riderLoop(r: SimRider) {
    await sleep(rnd(0, 5000)); // stagger pings
    let lastPing = 0;
    while (!done()) {
      const now = Date.now();
      if (now - lastPing >= 5000) {
        const dt = lastPing ? (now - lastPing) / 1000 : 0;
        lastPing = now;
        const task = r.tasks[0];
        if (task) {
          const target = task.phase === 'to_pickup' ? task.pickup : task.dropoff;
          r.pos = stepToward(r.pos, target, speed * dt);
          await api('POST', `/api/riders/${r.id}/location`, r.token, { lat: r.pos.lat, lng: r.pos.lng, speed });
          stats.pings++;
          if (haversine(r.pos, target) < 30) {
            if (task.phase === 'to_pickup') {
              const res = await api('POST', `/api/orders/${task.orderId}/status`, r.token, { status: 'PICKED_UP' });
              if (res.status === 200) { stats.picked_up++; task.phase = 'to_dropoff'; }
              else if (res.json?.error?.code === 'ILLEGAL_TRANSITION' || res.status === 403) r.tasks.shift();
            } else {
              const res = await api('POST', `/api/orders/${task.orderId}/status`, r.token, { status: 'DELIVERED' });
              if (res.status === 200) stats.delivered++;
              r.tasks.shift();
            }
          }
        } else {
          // idle riders drift a little
          r.pos = stepToward(r.pos, randomNear(r.pos, 300), 3 * dt);
          await api('POST', `/api/riders/${r.id}/location`, r.token, { lat: r.pos.lat, lng: r.pos.lng });
          stats.pings++;
        }
      }
      const offers = await api('GET', `/api/riders/${r.id}/offers`, r.token);
      for (const f of offers.json?.offers ?? []) {
        if (r.busyOffers.has(f.offer_id)) continue;
        r.busyOffers.add(f.offer_id);
        const roll = Math.random();
        if (roll < (o.ignoreRate ?? 0.08)) { stats.ignored_offers++; continue; } // let it time out
        if (roll < (o.ignoreRate ?? 0.08) + (o.rejectRate ?? 0.04)) {
          await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/reject`, r.token); stats.rejected_offers++; continue;
        }
        void (async () => {
          await sleep(rnd(200, 2500)); // human reaction time
          const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
          if (res.status === 200) { stats.accepted_offers++; r.tasks.push({ orderId: f.order_id, pickup: f.pickup, dropoff: f.dropoff, phase: 'to_pickup' }); }
          else if (res.json?.error?.code === 'OFFER_EXPIRED') stats.late_accepts_refused++;
        })();
      }
      await sleep(rnd(800, 1400));
    }
  }

  // ---- order lifecycle (customer -> provider -> restaurant) ----
  async function orderFlow(i: number) {
    const c = customers[i % customers.length];
    const rest = restaurants[Math.floor(Math.random() * restaurants.length)];
    const res = await api('POST', '/api/orders', c.token, {
      restaurant_id: rest.id,
      items: [{ name: ['Biryani', 'Dosa', 'Paneer Roll', 'Thali', 'Momos'][i % 5], qty: 1 + (i % 3), price: 120 + (i % 7) * 30 }],
    }, { 'Idempotency-Key': crypto.randomUUID() });
    if (res.status !== 201) return;
    stats.created++;
    const order = res.json;
    orderIds.push(order.id);
    const raw = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
    const paid = await api('POST', '/api/payments/webhook', undefined, raw, { 'X-Signature': `t=${t},v1=${sig}` });
    if (paid.status !== 200) return;
    stats.paid++;
    await sleep(rnd(200, 1500));
    await api('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'ACCEPTED' });
    const [a, b] = o.prepSec ?? [2, 10];
    await sleep(rnd(a, b) * 1000);
    const r = await api('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'READY' });
    if (r.status === 200) stats.ready++;
  }

  const riderLoops = riders.map((r) => riderLoop(r));
  log(`[sim] ${N.riders} riders online; placing ${N.orders} orders over ${duration}s`);
  const flows: Promise<void>[] = [];
  const progress = setInterval(() => log(`[sim] t+${Math.round((Date.now() - t0) / 1000)}s ${JSON.stringify(stats)}`), 10_000);
  for (let i = 0; i < N.orders && !stop.stop; i++) {
    flows.push(orderFlow(i));
    await sleep((duration * 1000) / N.orders);
  }
  await Promise.all(flows);
  await Promise.all(riderLoops);
  clearInterval(progress);

  let audit: any = null, metrics: any = null;
  const login = await api('POST', '/api/auth/login', undefined, { email: o.adminEmail ?? 'admin@tomato.dev', password: o.adminPassword ?? 'admin123' });
  if (login.status === 200) {
    audit = (await api('GET', '/api/admin/audit', login.json.token)).json;
    metrics = (await api('GET', '/api/admin/metrics', login.json.token)).json;
  }
  const summary = { elapsed_sec: Math.round((Date.now() - t0) / 1000), stats, error_samples: errSamples, audit_ok: audit?.ok ?? null, audit_checks: audit?.checks, assignment_latency_seconds: metrics?.assignment_latency_seconds, offers_by_status: metrics?.offers_by_status, batched_offers: metrics?.batched_offers };
  log(`[sim] done: ${JSON.stringify(summary, null, 2)}`);
  return summary;
}
