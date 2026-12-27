import crypto from 'node:crypto';
import { AppError } from '../../lib/errors.js';

export function sign(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/**
 * Verifies `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * - constant-time compare against every v1 provided (supports secret rotation)
 * - rejects timestamps outside ±tolerance (stops replays of old captured requests)
 * Returns the matched v1 (used as the replay fingerprint).
 */
export function verifySignature(header: string | undefined, rawBody: string, secret: string, toleranceSec: number, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!header) throw new AppError(400, 'SIGNATURE_MISSING', 'X-Signature header is required');
  let t: number | null = null;
  const v1s: string[] = [];
  for (const part of header.split(',')) {
    const [k, ...rest] = part.trim().split('=');
    const v = rest.join('=');
    if (k === 't') t = /^\d+$/.test(v) ? Number(v) : NaN;
    else if (k === 'v1' && v) v1s.push(v.toLowerCase());
  }
  if (t === null || Number.isNaN(t) || v1s.length === 0) throw new AppError(400, 'SIGNATURE_MALFORMED', 'X-Signature must look like t=<unix seconds>,v1=<hex>');
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const match = v1s.find((v) => {
    if (!/^[0-9a-f]+$/.test(v) || v.length !== expected.length * 2) return false;
    return crypto.timingSafeEqual(Buffer.from(v, 'hex'), expected);
  });
  if (!match) throw new AppError(401, 'SIGNATURE_INVALID', 'Webhook signature verification failed');
  if (Math.abs(nowSec - t) > toleranceSec) {
    throw new AppError(400, 'SIGNATURE_TIMESTAMP_OUT_OF_TOLERANCE', `Webhook timestamp is outside the ±${toleranceSec}s tolerance window (possible replay)`, { t, now: nowSec });
  }
  return match;
}
