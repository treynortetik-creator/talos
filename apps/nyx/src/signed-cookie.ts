import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Clock } from './clock.ts';

/** A small signed value for short-lived cookies: base64url(json).base64url(hmac-sha256). The payload carries its own expiry. */
export function signValue(key: Buffer, purpose: 'authz' | 'login', payload: Record<string, unknown>, ttlMs: number, clock: Clock): string {
  const body = Buffer.from(JSON.stringify({ ...payload, t: purpose, exp: clock.now() + ttlMs })).toString('base64url');
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}
export function verifyValue(key: Buffer, purpose: 'authz' | 'login', value: string | undefined, clock: Clock): Record<string, any> | null {
  if (!value || value.length > 2000) return null;
  const [body, mac, extra] = value.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const want = createHmac('sha256', key).update(body).digest();
  let got: Buffer;
  try { got = Buffer.from(mac, 'base64url'); } catch { return null; }
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return typeof p === 'object' && p && p.t === purpose && typeof p.exp === 'number' && p.exp > clock.now() ? p : null;
  } catch { return null; }
}
export function shortCookie(name: string, value: string, secure: boolean, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}; Max-Age=${maxAgeSeconds}`;
}
