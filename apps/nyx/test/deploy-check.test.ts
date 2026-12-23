// scripts/deploy-check.ts against a stand-in for a deployment: one server plays the edge (its /healthz is what each case says), the core's upload
// refusal, the web app's upload page and the edge's 413. The real stack (Caddy, core, web app) is the stack driver's job; this pins the messages.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import { EDGE_ROUTES_HASH, EDGE_UPLOAD_MAX, routesHash } from '../src/edge.ts';

const SCRIPT = new URL('../scripts/deploy-check.ts', import.meta.url).pathname;
const ROUTES = readFileSync(new URL('../edge/routes.caddy', import.meta.url), 'utf8');
const CADDYFILE = readFileSync(new URL('../edge/Caddyfile', import.meta.url), 'utf8');
let health: unknown, coreHealth: unknown;
let srv: http.Server, base: string;

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === '' ? '' : JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/healthz') { if (typeof health !== 'string') return send(200, health); res.writeHead(200, { 'content-type': 'application/json' }); return res.end(health); }
    if (req.method === 'GET' && req.url === '/core/healthz') return send(200, coreHealth);
    const u = req.url ?? '';
    if (/^\/upload\/import\/[A-Za-z0-9_.-]{20,200}$/.test(u)) { req.resume(); return send(403, { error: { code: 'bad_token' } }); }
    if (u === '/import/upload') { req.resume(); req.on('end', () => send(401, { error: 'sign in' })); return; }
    req.resume(); req.on('end', () => send(413, ''));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }));

const check = (...args: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(process.execPath, [SCRIPT, base, ...args], { timeout: 60_000 }, (e, stdout, stderr) => resolve({ code: e ? (e as any).code ?? -1 : 0, out: (stdout + stderr).trim() }));
});
const edge = (o: Record<string, unknown>) => ({ ok: true, edge: { upload_max: EDGE_UPLOAD_MAX, ...o } });

describe('deploy-check: the edge\'s routes hash', () => {
  it('passes when the edge reports the hash this checkout expects', async () => {
    health = edge({ routes_hash: EDGE_ROUTES_HASH });
    const r = await check();
    expect(r.out).toMatch(/^deploy-check: OK \(edge upload_max 209715200, routes_hash [0-9a-f]{12}\.\.\., as this checkout expects;/);
    expect(r.code).toBe(0);
  });
  it('fails with one plain line when the edge was built from another routes.caddy (one route line changed, the edge not rebuilt)', async () => {
    const stale = routesHash([CADDYFILE, ROUTES.replace('max_size 4096', 'max_size 8192')]);
    expect(stale).not.toBe(EDGE_ROUTES_HASH);
    health = edge({ routes_hash: stale });
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toBe(`FAIL edge /healthz: routes_hash is ${stale.slice(0, 12)}..., this checkout expects ${EDGE_ROUTES_HASH.slice(0, 12)}...: the edge runs another edge/Caddyfile or edge/routes.caddy (deploy the edge again, or check out the commit that is deployed and run this again)`);
  });
});

