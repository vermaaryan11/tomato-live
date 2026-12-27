/**
 * End-to-end smoke test against a running deployment (local or live).
 *   BASE_URL=https://your-app.example.com npx tsx scripts/smoke.ts
 * Walks the whole contract: actors -> order (idempotent) -> illegal transitions -> forged/replayed/valid webhook
 * -> accept -> ready -> async dispatch offer -> accept -> SSE tracking with ETA -> pickup -> deliver -> AI support -> audit.
 */
import crypto from 'node:crypto';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
let failures = 0;
const ok = (cond: unknown, msg: string, extra?: unknown) => {
  if (cond) console.log(`  ✔ ${msg}`);
  else { failures++; console.log(`  ✘ ${msg}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ''); }
};
async function api(method: string, path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, json, headers: res.headers };
}
const sig = (raw: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${crypto.createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`Smoke test against ${BASE}`);
  const near = { lat: 12.9716, lng: 77.5946 };
  console.log('1. actors');
  const actors = await api('POST', '/api/eval/actors', { riders: 3, restaurants: 1, customers: 1, near, rider_capacity: 2 });
  ok(actors.status < 300 && actors.json.riders?.length === 3, 'POST /api/eval/actors', actors.json);
  const [rider] = actors.json.riders; const rest = actors.json.restaurants[0]; const cust = actors.json.customers[0];
  for (const r of actors.json.riders) await api('POST', `/api/riders/${r.id}/location`, { lat: near.lat + 0.001, lng: near.lng + 0.001 }, r.token);

  console.log('2. orders + idempotency + validation');
  const key = crypto.randomUUID();
  const body = { restaurant_id: rest.id, items: [{ name: 'Masala Dosa', qty: 2, price: 120 }], dropoff: { lat: near.lat + 0.01, lng: near.lng + 0.01 } };
  const o1 = await api('POST', '/api/orders', body, cust.token, { 'Idempotency-Key': key });
  ok(o1.status === 201 && o1.json.id && o1.json.status === 'PLACED' && typeof o1.json.total === 'number', 'create order -> 201 PLACED with total', o1.json);
  const o2 = await api('POST', '/api/orders', body, cust.token, { 'Idempotency-Key': key });
  ok(o2.status === 200 && o2.json.id === o1.json.id, 'same Idempotency-Key -> same order', o2.json);
  const o3 = await api('POST', '/api/orders', { ...body, items: [{ name: 'X', qty: 1, price: 1 }] }, cust.token, { 'Idempotency-Key': key });
  ok(o3.status === 422 && o3.json.error?.code === 'IDEMPOTENCY_KEY_REUSED', 'same key, different body -> 422', o3.json);
  const noKey = await api('POST', '/api/orders', body, cust.token);
  ok(noKey.status === 400 && noKey.json.error?.code, 'missing Idempotency-Key -> 400', noKey.json);
  const noAuth = await api('POST', '/api/orders', body, undefined, { 'Idempotency-Key': crypto.randomUUID() });
  ok(noAuth.status === 401 && noAuth.json.error?.code === 'UNAUTHORIZED', 'no token -> 401', noAuth.json);
  const order = o1.json;

  console.log('3. state machine');
  const ill = await api('POST', `/api/orders/${order.id}/status`, { status: 'DELIVERED' }, rest.token);
  ok(ill.status === 409 && ill.json.error?.code === 'ILLEGAL_TRANSITION', 'PLACED -> DELIVERED rejected', ill.json);
  const early = await api('POST', `/api/orders/${order.id}/status`, { status: 'ACCEPTED' }, rest.token);
  ok(early.status === 409 && early.json.error?.code === 'PAYMENT_NOT_COMPLETED', 'accept before payment rejected', early.json);
  const wrongRole = await api('POST', `/api/orders/${order.id}/status`, { status: 'ACCEPTED' }, cust.token);
  ok(wrongRole.status === 403, 'customer cannot accept -> 403', wrongRole.json);

  console.log('4. payment webhook');
  const evt = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const forged = await api('POST', '/api/payments/webhook', evt, undefined, { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` });
  ok(forged.status === 401 || forged.status === 400, 'forged signature rejected', forged.json);
  const stale = await api('POST', '/api/payments/webhook', evt, undefined, { 'X-Signature': sig(evt, Math.floor(Date.now() / 1000) - 3600) });
  ok(stale.status >= 400 && stale.status < 500, 'stale timestamp rejected', stale.json);
  const s = sig(evt);
  const good = await api('POST', '/api/payments/webhook', evt, undefined, { 'X-Signature': s });
  ok(good.status === 200 && good.json.outcome === 'payment_recorded', 'valid webhook processed', good.json);
  const replay = await api('POST', '/api/payments/webhook', evt, undefined, { 'X-Signature': s });
  ok(replay.status === 409, 'byte-identical replay rejected', replay.json);
  await sleep(1100);
  const retry = await api('POST', '/api/payments/webhook', evt, undefined, { 'X-Signature': sig(evt) });
  ok(retry.status === 200 && retry.json.duplicate === true, 're-signed retry is idempotent (processed once)', retry.json);

  console.log('5. kitchen');
  const acc = await api('POST', `/api/orders/${order.id}/status`, { status: 'ACCEPTED' }, rest.token);
  ok(acc.status === 200 && acc.json.status === 'ACCEPTED', 'restaurant accepts after payment', acc.json);
  const rdy = await api('POST', `/api/orders/${order.id}/status`, { status: 'READY' }, rest.token);
  ok(rdy.status === 200 && rdy.json.status === 'READY', 'READY (dispatch enqueued)', rdy.json);

  console.log('6. dispatch');
  let offer: any = null; let offeredRider: any = null;
  for (let i = 0; i < 40 && !offer; i++) {
    for (const r of actors.json.riders) {
      const res = await api('GET', `/api/riders/${r.id}/offers`, undefined, r.token);
      const f = res.json.offers?.find((x: any) => x.order_id === order.id);
      if (f) { offer = f; offeredRider = r; break; }
    }
    if (!offer) await sleep(250);
  }
  ok(offer?.offer_id, 'an offer reached the nearest rider', offer);

  // tracking stream
  const events: any[] = [];
  const ctrl = new AbortController();
  const stream = fetch(`${BASE}/api/orders/${order.id}/track?token=${cust.token}`, { signal: ctrl.signal }).then(async (res) => {
    const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /event: (.*)/.exec(chunk)?.[1]; const data = /data: (.*)/.exec(chunk)?.[1];
        if (ev && data) events.push({ ev, data: JSON.parse(data) });
      }
    }
  }).catch(() => {});
  await sleep(500);

  if (offer) {
    const other = actors.json.riders.find((r: any) => r.id !== offeredRider.id);
    const steal = await api('POST', `/api/riders/${other.id}/offers/${offer.offer_id}/accept`, undefined, other.token);
    ok(steal.status === 404 || steal.status === 403, "another rider cannot accept someone else's offer", steal.json);
    const a = await api('POST', `/api/riders/${offeredRider.id}/offers/${offer.offer_id}/accept`, undefined, offeredRider.token);
    ok(a.status === 200 && a.json.order?.rider_id === offeredRider.id, 'rider accepts -> assigned', a.json);
    const a2 = await api('POST', `/api/riders/${offeredRider.id}/offers/${offer.offer_id}/accept`, undefined, offeredRider.token);
    ok(a2.status === 200 && a2.json.already_accepted === true, 'double accept is idempotent', a2.json);
    // rider moves
    await api('POST', `/api/riders/${offeredRider.id}/location`, { lat: near.lat + 0.002, lng: near.lng + 0.002, speed: 6 }, offeredRider.token);
    await sleep(600);
    const pk = await api('POST', `/api/orders/${order.id}/status`, { status: 'PICKED_UP' }, offeredRider.token);
    ok(pk.status === 200 && pk.json.status === 'PICKED_UP', 'rider PICKED_UP', pk.json);
    await api('POST', `/api/riders/${offeredRider.id}/location`, { lat: near.lat + 0.006, lng: near.lng + 0.006 }, offeredRider.token);
    await sleep(600);
    const g = await api('GET', `/api/orders/${order.id}`, undefined, cust.token);
    ok(g.status === 200 && g.json.eta?.eta_seconds > 0 && g.json.rider?.location, 'GET order shows rider location + ETA', g.json.eta);
    const ask = await api('POST', '/api/support/ask', { order_id: order.id, question: 'Where is my order?' }, cust.token);
    ok(ask.status === 200 && ask.json.facts?.status === 'PICKED_UP' && ask.json.tool_calls?.length, `AI support grounded (${ask.json.engine}): "${ask.json.answer}"`, ask.json);
    const dl = await api('POST', `/api/orders/${order.id}/status`, { status: 'DELIVERED' }, offeredRider.token);
    ok(dl.status === 200 && dl.json.status === 'DELIVERED', 'DELIVERED', dl.json);
    const after = await api('POST', `/api/orders/${order.id}/status`, { status: 'CANCELLED' }, cust.token);
    ok(after.status === 409, 'cannot cancel a delivered order', after.json);
  }
  await sleep(800); ctrl.abort(); await stream;
  const kinds = events.map((e) => e.ev);
  ok(kinds.includes('snapshot') && kinds.includes('assigned') && kinds.includes('location') && kinds.includes('status'), `SSE events received: ${[...new Set(kinds)].join(', ')}`);
  ok(events.some((e) => e.ev === 'location' && e.data.eta?.eta_seconds > 0), 'location events carry a live ETA');

  console.log('7. offline + audit');
  const rs = await api('GET', `/api/riders/${rider.id}`, undefined, rider.token);
  ok(rs.status === 200 && rs.json.status === 'online', 'rider status online', rs.json);
  const login = await api('POST', '/api/auth/login', { email: 'admin@tomato.dev', password: process.env.ADMIN_PASSWORD ?? 'admin123' });
  if (login.status === 200) {
    const audit = await api('GET', '/api/admin/audit', undefined, login.json.token);
    ok(audit.json.ok === true, 'invariant audit clean (no double assignment / capacity violations)', audit.json.checks);
  }
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
