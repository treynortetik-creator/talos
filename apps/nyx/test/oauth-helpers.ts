import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { TestDb } from './helpers.ts';
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';
import { FakeClock } from '../src/clock.ts';
import { Keyring } from '../src/jwt.ts';
import { runAdmin } from '../src/admin.ts';

export const PUBLIC = 'http://127.0.0.1:43940';
export const RESOURCE = `${PUBLIC}/mcp`;
export const KEYS = Keyring.parse(`k1:${Buffer.alloc(32, 7).toString('base64url')}`);
export const COOKIE_KEY = Buffer.alloc(32, 9);
export const OTHER_KEYS = Keyring.parse(`k1:${Buffer.alloc(32, 8).toString('base64url')}`);

export interface Auth { base: string; srv: http.Server; clock: FakeClock; dev: DevTokenAuth; close(): Promise<void> }
export async function startAuth(db: TestDb, o: { relayCallback?: string; dev?: boolean; nodeEnv?: string; publicUrl?: string; allowedEmails?: string[]; google?: any; edgeKey?: string } = {}): Promise<Auth> {
  const clock = new FakeClock(Date.UTC(2031, 5, 1, 12, 0, 0));
  const dev = new DevTokenAuth(Buffer.from('test-only-key-test-only-key-test-only'));
  const srv = createNyxServer({
    pool: db.app, relayCallback: o.relayCallback, verifier: dev, dev: { auth: dev, enabled: o.dev ?? true }, publicUrl: o.publicUrl ?? PUBLIC, nodeEnv: o.nodeEnv ?? 'test',
    clock, keyring: KEYS, cookieKey: COOKIE_KEY, allowedEmails: o.allowedEmails, google: o.google, edgeKey: o.edgeKey,
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { base, srv, clock, dev, close: () => new Promise((r) => srv.close(() => r())) };
}

export const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };

export interface Res { status: number; headers: Headers; text: string; json: any; location: string | null }

/** One browser: a cookie jar, manual redirects, and an Origin on posts like a real page on the public address. */
export class Browser {
  jar = new Map<string, string>();
  base: string; origin: string;
  constructor(base: string, origin = PUBLIC) { this.base = base; this.origin = origin; }
  cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method: string, path: string, o: { form?: Record<string, string>; origin?: string | null; headers?: Record<string, string>; raw?: string; ct?: string } = {}): Promise<Res> {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    const ck = this.cookieHeader(); if (ck) headers.cookie = ck;
    if (method === 'POST') { const origin = o.origin === undefined ? this.origin : o.origin; if (origin !== null) headers.origin = origin; }
    let body: string | undefined;
    if (o.form) { body = new URLSearchParams(o.form).toString(); headers['content-type'] = 'application/x-www-form-urlencoded'; }
    if (o.raw !== undefined) { body = o.raw; headers['content-type'] = o.ct ?? 'application/x-www-form-urlencoded'; }
    const r = await fetch(`${this.base}${path}`, { method, headers, body, redirect: 'manual' });
    for (const sc of r.headers.getSetCookie()) {
      const [kv] = sc.split(';'); const i = kv.indexOf('=');
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (/Max-Age=0/i.test(sc) || v === '') this.jar.delete(k); else this.jar.set(k, v);
    }
    const text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, headers: r.headers, text, json, location: r.headers.get('location') };
  }
  get(p: string, o = {}) { return this.req('GET', p, o); }
  post(p: string, form: Record<string, string>, o: { origin?: string | null } = {}) { return this.req('POST', p, { form, ...o }); }
}

export async function register(a: Auth, redirect = 'http://127.0.0.1:5555/callback', name = 'Test App'): Promise<string> {
  const r = await fetch(`${a.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], client_name: name, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  if (r.status !== 201) throw new Error(`register gave ${r.status}: ${await r.text()}`);
  return (await r.json()).client_id as string;
}

export function authorizeUrl(clientId: string, challenge: string, o: { redirect?: string; resource?: string | null; scope?: string; state?: string } = {}) {
  const p = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: o.redirect ?? 'http://127.0.0.1:5555/callback', code_challenge: challenge, code_challenge_method: 'S256', state: o.state ?? 'st-1' });
  if (o.resource !== null) p.set('resource', o.resource ?? RESOURCE);
  if (o.scope) p.set('scope', o.scope);
  return `/authorize?${p}`;
}

/** The handle gets a password through a real admin link and the real set-password post. Returns a signed-in browser. */
export async function setPassword(a: Pick<Auth, 'base'>, db: TestDb, handle: string, password: string, publicUrl = PUBLIC): Promise<{ secret: string; link: string }> {
  const link = await runAdmin(db.admin, ['set-password-link', handle], { publicUrl });
  const secret = /#s=([A-Za-z0-9_-]+)&u=/.exec(link)![1];
  const b = new Browser(a.base, publicUrl);
  const r = await b.post('/auth/set-password', { secret, password });
  if (r.status !== 303 || r.location !== '/') throw new Error(`set-password gave ${r.status} ${r.location}`);
  return { secret, link };
}

export async function tokenPost(a: Auth, form: Record<string, string>, headers: Record<string, string> = {}) {
  const r = await fetch(`${a.base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form) });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: r.status, json, text, headers: r.headers };
}

/** Drives the whole chain for one person who already has a password. Returns the pieces tests assert on. */
export async function connect(a: Auth, handle: string, password: string, o: { scope?: string; client?: string; redirect?: string; browser?: Browser } = {}) {
  const redirect = o.redirect ?? 'http://127.0.0.1:5555/callback';
  const clientId = o.client ?? await register(a, redirect);
  const { verifier, challenge } = pkce();
  const b = o.browser ?? new Browser(a.base);
  const au = await b.get(authorizeUrl(clientId, challenge, { scope: o.scope, redirect }));
  let consentPath = au.location!;
  if (consentPath.startsWith('/sign-in')) {
    const rt = new URL(consentPath, 'http://x').searchParams.get('return_to')!;
    const si = await b.post('/auth/password', { username: handle, password, return_to: rt });
    consentPath = si.location!;
  }
  const page = await b.get(consentPath);
  const reqId = new URL(consentPath, 'http://x').searchParams.get('req')!;
  const dec = await b.post('/oauth/consent', { req: reqId, decision: 'approve' });
  const cb = new URL(dec.location!);
  const code = cb.searchParams.get('code')!;
  const tok = await tokenPost(a, { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: redirect, resource: RESOURCE });
  return { clientId, verifier, challenge, browser: b, au, page, dec, cb, code, tok, reqId, redirect };
}

export async function mcpCall(a: Auth, token: string, name = 'nyx_search', args: Record<string, unknown> = {}) {
  const r = await fetch(`${a.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return { status: r.status, text: await r.text(), headers: r.headers };
}
