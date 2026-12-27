import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
const { assertTransition, parseStatus, TRANSITIONS } = await import('../src/modules/orders/stateMachine.js');
const { sign, verifySignature } = await import('../src/modules/payments/signature.js');
const { computeEta } = await import('../src/modules/tracking/eta.js');
const { contradictsStatus, detectIntent } = await import('../src/modules/support/agent.js');

const base = { customer_id: 'c', restaurant_id: 'r', rider_id: null as string | null, payment_status: 'PAID' };
const err = (fn: () => void) => { try { fn(); return null; } catch (e: any) { return e.code; } };

test('state machine: only legal edges', () => {
  const all = Object.keys(TRANSITIONS) as any[];
  for (const from of all) for (const to of all) {
    const legal = TRANSITIONS[from as keyof typeof TRANSITIONS].includes(to);
    const code = err(() => assertTransition({ ...base, rider_id: 'x', status: from }, to, { id: 'admin', role: 'admin' }));
    if (legal) assert.equal(code, null, `${from}->${to} should be legal for admin`);
    else assert.equal(code, 'ILLEGAL_TRANSITION', `${from}->${to} should be illegal`);
  }
});

test('state machine: roles and preconditions', () => {
  assert.equal(err(() => assertTransition({ ...base, payment_status: 'PENDING', status: 'PLACED' }, 'ACCEPTED', { id: 'r', role: 'restaurant' })), 'PAYMENT_NOT_COMPLETED');
  assert.equal(err(() => assertTransition({ ...base, status: 'PLACED' }, 'ACCEPTED', { id: 'other', role: 'restaurant' })), 'FORBIDDEN');
  assert.equal(err(() => assertTransition({ ...base, status: 'PLACED' }, 'ACCEPTED', { id: 'c', role: 'customer' })), 'FORBIDDEN');
  assert.equal(err(() => assertTransition({ ...base, status: 'READY' }, 'PICKED_UP', { id: 'x', role: 'rider' })), 'RIDER_NOT_ASSIGNED');
  assert.equal(err(() => assertTransition({ ...base, rider_id: 'x', status: 'READY' }, 'PICKED_UP', { id: 'y', role: 'rider' })), 'FORBIDDEN');
  assert.equal(err(() => assertTransition({ ...base, rider_id: 'x', status: 'READY' }, 'PICKED_UP', { id: 'x', role: 'rider' })), null);
  // cancellation rules
  assert.equal(err(() => assertTransition({ ...base, status: 'ACCEPTED' }, 'CANCELLED', { id: 'c', role: 'customer' })), null);
  assert.equal(err(() => assertTransition({ ...base, status: 'READY' }, 'CANCELLED', { id: 'c', role: 'customer' })), 'ILLEGAL_TRANSITION');
  assert.equal(err(() => assertTransition({ ...base, status: 'READY' }, 'CANCELLED', { id: 'r', role: 'restaurant' })), null);
  assert.equal(err(() => assertTransition({ ...base, rider_id: 'x', status: 'PICKED_UP' }, 'CANCELLED', { id: 'r', role: 'restaurant' })), 'ILLEGAL_TRANSITION');
  assert.equal(err(() => assertTransition({ ...base, status: 'PLACED' }, 'CANCELLED', { id: 'someone', role: 'customer' })), 'FORBIDDEN');
  assert.equal(parseStatus('picked_up'), 'PICKED_UP');
  assert.equal(err(() => parseStatus('teleported')), 'INVALID_STATUS');
});

test('webhook signature: valid, forged, stale, malformed, rotated', () => {
  const body = '{"id":"evt_1","type":"payment.succeeded"}';
  const h = sign('s3cret', body);
  assert.ok(verifySignature(h, body, 's3cret', 300));
  assert.equal(err(() => verifySignature(h, body + ' ', 's3cret', 300)), 'SIGNATURE_INVALID');
  assert.equal(err(() => verifySignature(h, body, 'wrong', 300)), 'SIGNATURE_INVALID');
  assert.equal(err(() => verifySignature(sign('s3cret', body, Math.floor(Date.now() / 1000) - 1000), body, 's3cret', 300)), 'SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE');
  assert.equal(err(() => verifySignature('garbage', body, 's3cret', 300)), 'SIGNATURE_MALFORMED');
  assert.equal(err(() => verifySignature(undefined, body, 's3cret', 300)), 'SIGNATURE_MISSING');
  const t = h.split(',')[0];
  assert.ok(verifySignature(`${t},v1=${'a'.repeat(64)},${h.split(',')[1]}`, body, 's3cret', 300), 'any matching v1 accepted');
});

test('ETA is stage-aware and monotone in distance', () => {
  const o = { status: 'PICKED_UP', rider_id: 'r', pickup: { lat: 12.97, lng: 77.59 }, dropoff: { lat: 12.99, lng: 77.61 }, created_at: new Date(), promised_at: new Date(Date.now() + 3600e3) };
  const far = computeEta(o, { riderId: 'r', lat: 12.97, lng: 77.59, ts: Date.now(), heading: null, speedMps: 6 });
  const close = computeEta(o, { riderId: 'r', lat: 12.985, lng: 77.605, ts: Date.now(), heading: null, speedMps: 6 });
  assert.equal(far.stage, 'rider_to_customer');
  assert.ok(far.eta_seconds! > close.eta_seconds! && close.eta_seconds! > 0);
  const parked = computeEta(o, { riderId: 'r', lat: 12.97, lng: 77.59, ts: Date.now(), heading: null, speedMps: 0 });
  assert.ok(parked.eta_seconds! < 3600, 'stationary rider does not explode the ETA');
  assert.equal(computeEta({ ...o, status: 'DELIVERED' }, null).eta_seconds, 0);
});

test('support guardrail catches invented statuses', () => {
  assert.ok(contradictsStatus('Great news, your order has been delivered!', 'PICKED_UP'));
  assert.ok(contradictsStatus('Your order was cancelled.', 'ACCEPTED'));
  assert.ok(contradictsStatus('It has been picked up and is on its way to you', 'ACCEPTED'));
  assert.equal(contradictsStatus('It is being prepared and will be picked up once ready.', 'ACCEPTED'), null);
  assert.equal(contradictsStatus("It hasn't been delivered yet; your rider is 2 km away.", 'PICKED_UP'), null);
  assert.equal(detectIntent('why is my order so late?'), 'why_is_it_late');
  assert.equal(detectIntent('where is my order'), 'where_is_my_order');
});
