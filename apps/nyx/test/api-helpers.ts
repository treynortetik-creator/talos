import type http from 'node:http';
import type { TestDb } from './helpers.ts';
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';

export const KEY = Buffer.from('test-only-key-test-only-key-test-only');

export interface Api { base: string; origin: string; srv: ReturnType<typeof createNyxServer>; auth: DevTokenAuth; close(): Promise<void> }

/** A real server on a random loopback port. publicUrl decides the cookie name and flags. */
export async function startApi(db: TestDb, o: { publicUrl?: string; dev?: boolean; nodeEnv?: string; clock?: import('../src/clock.ts').Clock; imports?: import('../src/imports.ts').ImportsConfig; edgeKey?: string; log?: (line: Record<string, unknown>) => void; requestBodyMs?: number } = {}): Promise<Api> {
  const auth = new DevTokenAuth(KEY);
  const publicUrl = o.publicUrl ?? 'http://127.0.0.1:43940';
  const srv = createNyxServer({
    pool: db.app, verifier: auth, publicUrl, nodeEnv: o.nodeEnv ?? 'test',
    dev: { auth, enabled: o.dev ?? true }, clock: o.clock, imports: o.imports && o.clock ? { clock: o.clock, ...o.imports } : o.imports, edgeKey: o.edgeKey, log: o.log, requestBodyMs: o.requestBodyMs,
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { base, origin: new URL(publicUrl).origin, srv, auth, close: () => new Promise((r) => srv.close(() => r())) };
}

export interface Res { status: number; headers: Headers; json: any; text: string }

/** A tiny cookie-jar client that behaves like the web server calling the core: cookie + the browser's Origin. */
export class Client {
  cookie: string | null = null;
  api: Api; sendOrigin: boolean;
  constructor(api: Api, sendOrigin = true) { this.api = api; this.sendOrigin = sendOrigin; }
  async req(method: string, path: string, body?: unknown, o: { origin?: string | null; headers?: Record<string, string>; raw?: string; noCookie?: boolean } = {}): Promise<Res> {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (this.cookie && !o.noCookie) headers.cookie = this.cookie;
    const origin = o.origin === undefined ? (this.sendOrigin ? this.api.origin : null) : o.origin;
    if (origin !== null) headers.origin = origin;
    let payload: string | undefined;
    if (o.raw !== undefined) { payload = o.raw; headers['content-type'] ??= 'application/json'; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] ??= 'application/json'; }
    const r = await fetch(`${this.api.base}${path}`, { method, headers, body: payload, redirect: 'manual' });
    const text = await r.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: r.status, headers: r.headers, json, text };
  }
  get(p: string, o = {}) { return this.req('GET', p, undefined, o); }
  put(p: string, b: unknown, o = {}) { return this.req('PUT', p, b, o); }
  del(p: string, o = {}) { return this.req('DELETE', p, undefined, o); }
  post(p: string, b?: unknown, o = {}) { return this.req('POST', p, b ?? {}, o); }
  /** Sign in through the dev route; keeps the cookie. */
  async signIn(handle: string): Promise<this> {
    const r = await fetch(`${this.api.base}/auth/dev?user=${handle}&return_to=/`, { redirect: 'manual' });
    if (r.status !== 302) throw new Error(`dev sign-in gave ${r.status}`);
    const sc = r.headers.getSetCookie()[0];
    this.cookie = sc.split(';')[0];
    return this;
  }
}
export const uuid = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
