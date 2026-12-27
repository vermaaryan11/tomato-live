import type { AppContext } from '../../context.js';
import { config } from '../../config.js';
import { haversine, round2, type LatLng } from '../../lib/geo.js';

const SURGE_RADIUS_KM = 3;

/**
 * Surge = local demand / local supply. Demand: unassigned open orders whose pickup is within 3 km.
 * Supply: online riders within 3 km. Multiplier in [1.0, 2.0], 0.1 steps.
 */
export async function surgeAt(ctx: AppContext, p: LatLng): Promise<{ multiplier: number; demand: number; supply: number }> {
  const dLat = SURGE_RADIUS_KM / 111.32;
  const dLng = dLat / Math.cos((p.lat * Math.PI) / 180);
  const [{ rows }, supply] = await Promise.all([
    ctx.pool.query(
      `SELECT count(*)::int AS n FROM orders
       WHERE status IN ('PLACED','ACCEPTED','READY') AND rider_id IS NULL
         AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
      [p.lat - dLat, p.lat + dLat, p.lng - dLng, p.lng + dLng],
    ),
    ctx.loc.countNearby(p, SURGE_RADIUS_KM),
  ]);
  const demand = rows[0].n as number;
  const ratio = (demand + 1) / (supply + 1);
  const multiplier = Math.min(2, Math.max(1, Math.round((1 + Math.max(0, ratio - 1) * 0.5) * 10) / 10));
  return { multiplier, demand, supply };
}

export function deliveryFee(pickup: LatLng, dropoff: LatLng, surge: number): number {
  const km = (haversine(pickup, dropoff) * config.roadFactor) / 1000;
  const base = 25 + Math.max(0, km - 1) * 7;
  return round2(base * surge);
}

/** Promise to the customer at order time: prep + assignment + travel + buffer. */
export function promisedAt(pickup: LatLng, dropoff: LatLng, from = Date.now()): Date {
  const travelSec = (haversine(pickup, dropoff) * config.roadFactor) / config.defaultSpeedMps;
  const sec = config.prepMinutes * 60 + 120 + 300 + travelSec + 300; // prep + assign + pickup leg + travel + buffer
  return new Date(from + sec * 1000);
}
