import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { haversine } from '../../lib/geo.js';
import type { OrderRow } from '../orders/service.js';
import { computeEta } from '../tracking/eta.js';

export type DelayCode =
  | 'PAYMENT_PENDING' | 'RESTAURANT_ACCEPTANCE_DELAY' | 'KITCHEN_PREP_DELAY' | 'NO_RIDER_AVAILABLE'
  | 'OFFERS_DECLINED_OR_TIMED_OUT' | 'HIGH_DEMAND_SURGE' | 'RIDER_DELAYED_TO_PICKUP' | 'RIDER_UNREACHABLE' | 'DELIVERY_LEG_SLOW';

const LABEL: Record<DelayCode, string> = {
  PAYMENT_PENDING: 'Waiting for payment confirmation',
  RESTAURANT_ACCEPTANCE_DELAY: 'Restaurant slow to accept the order',
  KITCHEN_PREP_DELAY: 'Kitchen taking longer than usual to prepare',
  NO_RIDER_AVAILABLE: 'No free rider nearby',
  OFFERS_DECLINED_OR_TIMED_OUT: 'Riders declined or did not respond to the offer',
  HIGH_DEMAND_SURGE: 'High demand in the area (surge)',
  RIDER_DELAYED_TO_PICKUP: 'Rider taking longer than expected to reach the restaurant',
  RIDER_UNREACHABLE: 'Rider GPS signal lost (no location pings)',
  DELIVERY_LEG_SLOW: 'Slow progress on the way to the customer (traffic)',
};
// Higher weight = more likely the root cause when several apply.
const WEIGHT: Record<DelayCode, number> = {
  RIDER_UNREACHABLE: 90, KITCHEN_PREP_DELAY: 80, NO_RIDER_AVAILABLE: 75, OFFERS_DECLINED_OR_TIMED_OUT: 70, RESTAURANT_ACCEPTANCE_DELAY: 65,
  RIDER_DELAYED_TO_PICKUP: 60, DELIVERY_LEG_SLOW: 55, PAYMENT_PENDING: 50, HIGH_DEMAND_SURGE: 30,
};

const min = (ms: number) => Math.round(ms / 6000) / 10;

/**
 * Deterministic, explainable delay classifier for ops. Every reason carries the evidence (timestamps,
 * counts) it was derived from — no model output is involved, so it can never "invent" a cause.
 */
export async function classifyDelay(ctx: AppContext, o: OrderRow, now = Date.now()) {
  const ev = (await ctx.pool.query<{ type: string; data: any; created_at: Date }>('SELECT type, data, created_at FROM order_events WHERE order_id=$1 ORDER BY id', [o.id])).rows;
  const rider = o.rider_id ? await ctx.loc.get(o.rider_id) : null;
  const pickup = { lat: o.pickup_lat, lng: o.pickup_lng };
  const dropoff = { lat: o.dropoff_lat, lng: o.dropoff_lng };
  const eta = computeEta({ status: o.status, rider_id: o.rider_id, pickup, dropoff, created_at: o.created_at, accepted_at: o.accepted_at, promised_at: o.promised_at }, rider, now);
  const t = (d: Date | null) => (d ? new Date(d).getTime() : null);
  const prepMs = config.prepMinutes * 60_000;
  const reasons: { code: DelayCode; label: string; evidence: string }[] = [];
  const add = (code: DelayCode, evidence: string) => reasons.push({ code, label: LABEL[code], evidence });

  const created = t(o.created_at)!, paid = t(o.paid_at), accepted = t(o.accepted_at), ready = t(o.ready_at), assigned = t(o.assigned_at), picked = t(o.picked_up_at);
  const end = t(o.delivered_at) ?? t(o.cancelled_at) ?? now;

  if (o.payment_status !== 'PAID' && o.status === 'PLACED' && now - created > 3 * 60_000) add('PAYMENT_PENDING', `Order placed ${min(now - created)} min ago, payment status ${o.payment_status}`);
  if (paid && (accepted ?? end) - paid > 5 * 60_000) add('RESTAURANT_ACCEPTANCE_DELAY', `Paid ${min((accepted ?? end) - paid)} min before restaurant acceptance`);
  if (accepted && (ready ?? end) - accepted > prepMs + 5 * 60_000) add('KITCHEN_PREP_DELAY', `Preparation took ${min((ready ?? end) - accepted)} min vs ${config.prepMinutes} min expected`);
  const noRider = ev.filter((e) => e.type === 'NO_RIDER_AVAILABLE');
  if (noRider.length || (ready && !assigned && end - ready > 2 * 60_000)) {
    add('NO_RIDER_AVAILABLE', noRider.length ? `Dispatch found no available rider ${o.dispatch_attempts} time(s), radius up to ${Math.max(...noRider.map((e) => e.data?.radius_km ?? 0))} km` : `Ready for ${min(end - ready!)} min without a rider`);
  }
  const declined = ev.filter((e) => e.type === 'OFFER_EXPIRED' || e.type === 'OFFER_REJECTED');
  if (declined.length >= 2) add('OFFERS_DECLINED_OR_TIMED_OUT', `${declined.length} offers expired or were declined before assignment`);
  const placed = ev.find((e) => e.type === 'ORDER_PLACED');
  if (Number(placed?.data?.surge ?? o.surge_multiplier) >= 1.3) add('HIGH_DEMAND_SURGE', `Surge multiplier ${placed?.data?.surge ?? o.surge_multiplier} at order time (demand ${placed?.data?.demand ?? '?'} vs supply ${placed?.data?.supply ?? '?'})`);
  if (assigned && o.status === 'READY' && rider) {
    const expected = ((haversine(rider, pickup) * config.roadFactor) / config.defaultSpeedMps) * 1000;
    if (now - assigned > 2 * expected + 3 * 60_000) add('RIDER_DELAYED_TO_PICKUP', `Assigned ${min(now - assigned)} min ago, still ${Math.round(haversine(rider, pickup))} m from the restaurant`);
  }
  if (o.rider_id && (o.status === 'READY' || o.status === 'PICKED_UP')) {
    if (!rider || now - rider.ts > config.riderOfflineSec * 1000) add('RIDER_UNREACHABLE', rider ? `Last rider ping ${Math.round((now - rider.ts) / 1000)} s ago` : 'No rider location on record');
  }
  if (ev.some((e) => e.type === 'RIDER_WENT_OFFLINE') && !reasons.some((r) => r.code === 'RIDER_UNREACHABLE')) add('RIDER_UNREACHABLE', 'Rider went offline (60 s without pings) during this order');
  if (picked && o.status === 'PICKED_UP') {
    const legMs = ((haversine(pickup, dropoff) * config.roadFactor) / config.defaultSpeedMps) * 1000;
    if (now - picked > 1.5 * legMs + 3 * 60_000) add('DELIVERY_LEG_SLOW', `Picked up ${min(now - picked)} min ago; expected ~${min(legMs)} min for this distance`);
  }

  const promised = t(o.promised_at)!;
  const finalAt = o.status === 'DELIVERED' ? t(o.delivered_at)! : eta.eta_at ? new Date(eta.eta_at).getTime() : now;
  const lateMs = finalAt - promised;
  reasons.sort((a, b) => WEIGHT[b.code] - WEIGHT[a.code]);
  return {
    order_id: o.id,
    status: o.status,
    is_late: lateMs > 0,
    minutes_late: lateMs > 0 ? min(lateMs) : 0,
    promised_at: new Date(promised).toISOString(),
    expected_at: new Date(finalAt).toISOString(),
    primary_reason: reasons[0]?.code ?? (lateMs > 0 ? 'UNCLASSIFIED' : 'ON_TIME'),
    reasons,
    eta,
  };
}
