import { config } from '../../config.js';
import { haversine, type LatLng } from '../../lib/geo.js';
import type { RiderLocation } from '../../lib/locationStore.js';

export interface EtaInput {
  status: string; rider_id: string | null;
  pickup: LatLng; dropoff: LatLng;
  created_at: string | Date; accepted_at?: string | Date | null; promised_at: string | Date;
}
export interface Eta {
  stage: 'awaiting_payment_or_acceptance' | 'preparing' | 'finding_rider' | 'rider_to_restaurant' | 'rider_to_customer' | 'delivered' | 'cancelled';
  eta_seconds: number | null;
  eta_at: string | null;
  distance_remaining_m: number | null;
  speed_mps: number;
  promised_at: string;
  is_late: boolean;
  computed_at: string;
}

const HANDOVER_SEC = 60;    // time at the restaurant counter
const ASSIGN_SEC = 45;      // typical time to find + accept a rider
const TYPICAL_PICKUP_M = 1500;

/** Road distance estimate (haversine x road factor). */
const road = (a: LatLng, b: LatLng) => haversine(a, b) * config.roadFactor;

/**
 * Stage-aware ETA. Uses the rider's observed (smoothed) speed when moving, the city default otherwise,
 * clamped to sane bounds so a parked rider at a red light does not produce a 3-hour ETA.
 */
export function computeEta(o: EtaInput, rider: RiderLocation | null, now = Date.now()): Eta {
  const observed = rider?.speedMps ?? null;
  const speed = observed != null && observed >= 2 ? Math.min(Math.max(observed, 3), 12) : config.defaultSpeedMps;
  const prepSec = config.prepMinutes * 60;
  const promised = new Date(o.promised_at);
  let stage: Eta['stage'];
  let seconds: number | null = null;
  let dist: number | null = null;
  const deliveryLeg = road(o.pickup, o.dropoff);

  switch (o.status) {
    case 'PLACED':
      stage = 'awaiting_payment_or_acceptance';
      dist = deliveryLeg + TYPICAL_PICKUP_M;
      seconds = prepSec + ASSIGN_SEC + (TYPICAL_PICKUP_M + deliveryLeg) / speed + HANDOVER_SEC;
      break;
    case 'ACCEPTED': {
      stage = 'preparing';
      const acc = o.accepted_at ? new Date(o.accepted_at).getTime() : now;
      const prepLeft = Math.max(0, acc + prepSec * 1000 - now) / 1000;
      dist = deliveryLeg + TYPICAL_PICKUP_M;
      // the rider travels to the restaurant while food is cooking: take the max, not the sum
      seconds = Math.max(prepLeft, ASSIGN_SEC + TYPICAL_PICKUP_M / speed) + HANDOVER_SEC + deliveryLeg / speed;
      break;
    }
    case 'READY':
      if (o.rider_id && rider) {
        stage = 'rider_to_restaurant';
        const toPickup = road(rider, o.pickup);
        dist = toPickup + deliveryLeg;
        seconds = toPickup / speed + HANDOVER_SEC + deliveryLeg / speed;
      } else {
        stage = 'finding_rider';
        dist = TYPICAL_PICKUP_M + deliveryLeg;
        seconds = ASSIGN_SEC + TYPICAL_PICKUP_M / speed + HANDOVER_SEC + deliveryLeg / speed;
      }
      break;
    case 'PICKED_UP':
      stage = 'rider_to_customer';
      dist = rider ? road(rider, o.dropoff) : deliveryLeg;
      seconds = dist / speed;
      break;
    case 'DELIVERED':
      stage = 'delivered'; seconds = 0; dist = 0; break;
    default:
      stage = 'cancelled';
  }
  const etaAt = seconds != null ? new Date(now + seconds * 1000) : null;
  return {
    stage,
    eta_seconds: seconds != null ? Math.round(seconds) : null,
    eta_at: etaAt?.toISOString() ?? null,
    distance_remaining_m: dist != null ? Math.round(dist) : null,
    speed_mps: Math.round(speed * 10) / 10,
    promised_at: promised.toISOString(),
    is_late: !!etaAt && o.status !== 'DELIVERED' && etaAt.getTime() > promised.getTime(),
    computed_at: new Date(now).toISOString(),
  };
}
