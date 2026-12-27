import jwt from 'jsonwebtoken';
import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Principal { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { principal?: Principal }
}

export function signToken(p: Principal): string {
  return jwt.sign({ role: p.role }, config.jwtSecret, { subject: p.id, expiresIn: config.jwtTtl as any, issuer: 'tomato-live' });
}

export function verifyToken(token: string): Principal {
  try {
    const d = jwt.verify(token, config.jwtSecret, { issuer: 'tomato-live', algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (!d.sub || !['customer', 'restaurant', 'rider', 'admin'].includes(d.role)) throw new Error('bad claims');
    return { id: d.sub, role: d.role };
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

/** Extract bearer token from Authorization header, or ?token= (EventSource/WebSocket cannot set headers). */
export function tokenFrom(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  if (h && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '').trim();
  const q = (req.query as any)?.token;
  return typeof q === 'string' && q ? q : undefined;
}

export function authenticate(req: FastifyRequest): Principal {
  if (req.principal) return req.principal;
  const t = tokenFrom(req);
  if (!t) throw unauthorized();
  req.principal = verifyToken(t);
  return req.principal;
}

/** preHandler factory: require one of the given roles. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest) => {
    const p = authenticate(req);
    if (roles.length && !roles.includes(p.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
  };
}

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
export function checkPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash) return false;
  const h = crypto.scryptSync(pw, salt, 32);
  return crypto.timingSafeEqual(h, Buffer.from(hash, 'hex'));
}
