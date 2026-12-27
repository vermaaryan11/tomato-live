export interface LatLng { lat: number; lng: number }
const R = 6371000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Initial bearing a -> b in degrees [0,360). */
export function bearing(a: LatLng, b: LatLng): number {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** Random point uniformly inside a disc of radius `meters` around `c`. */
export function randomNear(c: LatLng, meters: number): LatLng {
  const r = meters * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(t)) / 111_320;
  const dLng = (r * Math.sin(t)) / (111_320 * Math.cos(rad(c.lat)));
  return { lat: round6(c.lat + dLat), lng: round6(c.lng + dLng) };
}

/** Move from a toward b by `meters` (straight line). */
export function stepToward(a: LatLng, b: LatLng, meters: number): LatLng {
  const d = haversine(a, b);
  if (d <= meters || d === 0) return { ...b };
  const f = meters / d;
  return { lat: round6(a.lat + (b.lat - a.lat) * f), lng: round6(a.lng + (b.lng - a.lng) * f) };
}

export const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
export const round2 = (n: number) => Math.round(n * 100) / 100;

export function isValidLatLng(p: any): p is LatLng {
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
}
