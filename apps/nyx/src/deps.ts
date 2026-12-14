import { createHash, timingSafeEqual } from 'node:crypto';
import type http from 'node:http';
import type pg from 'pg';
import type { Clock } from './clock.ts';
import type { Keyring } from './jwt.ts';
import type { TokenVerifier } from './auth.ts';
import { type CookieConfig, parseCookies } from './http.ts';
import { sessionUser } from './session.ts';
import { sessionHash } from './session.ts';

/** Everything the sign-in routes share. Built once from the public address; Host and X-Forwarded-* are never read. */
export interface Deps {
  pool: pg.Pool;
  clock: Clock;
  publicUrl: string;
  origin: string;
  /** The OAuth issuer and the /mcp resource, both from the public address. */
  issuer: string;
  resource: string;
  session: CookieConfig;
  authz: CookieConfig;
  login: CookieConfig;
  cookieKey: Buffer;
  keyring: Keyring;
  /** The dev bearer verifier, or null when the dev gate is closed (NYX_DEV off, or production). */
  devVerifier: TokenVerifier | null;
  /** The exact relay callbacks allowed as redirects (NYX_RELAY_CALLBACK); empty means hosted Talos reads are off. */
  relayCallbacks: readonly string[];
  edgeKey?: string;
  allowedEmails: Set<string>;
  oidc?: { org: string; issuer: string; clientId: string; clientSecret: string };
  google?: { clientId: string; clientSecret: string; discoveryUrl: string };
}

export const sha256 = (s: string | Buffer): Buffer => createHash('sha256').update(s).digest();
export const hex = (b: Buffer) => b.toString('hex');

/** The person behind the browser's session cookie, with the cookie's hash (the bind for a pending request). */
export async function sessionOf(d: Deps, req: http.IncomingMessage): Promise<{ userId: string; hash: Buffer } | null> {
  const v = parseCookies(req.headers.cookie).get(d.session.name);
  if (!v) return null;
  const userId = await sessionUser(d.pool, v, [...d.allowedEmails], d.oidc?.org);
  const hash = sessionHash(v);
  return userId && hash ? { userId, hash } : null;
}

/** The client address from Nyx-Client-IP, trusted only when Nyx-Edge-Key matches. Otherwise null. */
export function clientIp(d: Deps, req: http.IncomingMessage): string | null {
  const key = req.headers['nyx-edge-key'];
  const ip = req.headers['nyx-client-ip'];
  if (!d.edgeKey || typeof key !== 'string' || typeof ip !== 'string') return null;
  const a = Buffer.from(key), b = Buffer.from(d.edgeKey);
  return a.length === b.length && timingSafeEqual(a, b) && ip.length <= 64 ? ip : null;
}

export function sendText(res: http.ServerResponse, status: number, text: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(text);
}
export function redirect(res: http.ServerResponse, status: 302 | 303, location: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(status, { location, 'cache-control': 'no-store', ...headers });
  res.end();
}
