// scripts/deploy-check.ts against a stand-in for a deployment: one server plays the edge (its /healthz is what each case says), the core's upload
// refusal, the web app's upload page and the edge's 413. The real stack (Caddy, core, web app) is the stack driver's job; this pins the messages.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import { EDGE_ROUTES_HASH, EDGE_UPLOAD_MAX, routesHash } from '../src/edge.ts';
import { post } from '../scripts/deploy-post.ts';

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
  it('an edge from before the hash (the live answer {ok, edge: {upload_max, routes: 2}}): deploy the edge again, no crash', async () => {
    health = edge({ routes: 2 });
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toBe('FAIL edge /healthz: says no routes_hash (routes 2): an edge built before the routes hash; deploy the edge again');
  });
  it('an edge built from another Caddyfile (HSTS dropped, routes.caddy the same) fails too', async () => {
    const old = routesHash([CADDYFILE.replace(/^\theader Strict-Transport-Security .*\n/m, ''), ROUTES]);
    expect(old).not.toBe(EDGE_ROUTES_HASH);
    health = edge({ routes_hash: old });
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL edge \/healthz: routes_hash is [0-9a-f]{12}\.\.\., this checkout expects [0-9a-f]{12}\.\.\.: the edge runs another edge\/Caddyfile or edge\/routes.caddy/);
  });
  it('a hash file that holds something else: malformed, or an answer that is no longer JSON; its text is never printed', async () => {
    for (const bad of ['abc', 'A'.repeat(64), `${'a'.repeat(63)}g`, `${EDGE_ROUTES_HASH}\n`, 'secret-ish text']) {
      health = edge({ routes_hash: bad });
      const r = await check();
      expect(r.code, bad).toBe(1);
      expect(r.out, bad).toMatch(/^FAIL edge \/healthz: routes_hash is malformed \(not 64 hex digits; \d+ characters\): build and deploy the edge from edge\/Dockerfile$/);
      expect(r.out).not.toContain(bad.trim());
    }
    // what Caddy answers when the file holds abc"},"x":"injected: the text goes into the JSON as it is
    health = `{"ok":true,"edge":{"upload_max":${EDGE_UPLOAD_MAX},"routes_hash":"abc"},"x":"injected"}}`;
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL edge \/healthz: 200 but not JSON \(\d+ bytes\): a malformed routes_hash file breaks the answer/);
    expect(r.out).not.toContain('injected');
  });
  it('an edge not built by edge/Dockerfile (no hash file: an empty routes_hash) says so', async () => {
    health = edge({ routes_hash: '' });
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL edge \/healthz: routes_hash is empty: this edge was not built by edge\/Dockerfile/);
  });
  it('a /healthz with no edge part at all (an older edge, or a dev edge that sends /healthz to the web app)', async () => {
    health = { ok: true };
    const r = await check();
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL edge \/healthz: says no upload_max or routes_hash \(.*deploy the edge again\)$/);
  });
  it('--core: the core\'s own hash is what counts; a core without one is named', async () => {
    const other = 'a'.repeat(64);
    health = edge({ routes_hash: other });
    coreHealth = { ok: true, db: 'up', upload_max: EDGE_UPLOAD_MAX, routes_hash: other };
    expect((await check('--core', `${base}/core`)).out).toMatch(/^deploy-check: OK .*as the core expects;/);
    coreHealth = { ok: true, db: 'up', upload_max: EDGE_UPLOAD_MAX, routes: 2 };
    const r = await check('--core', `${base}/core`);
    expect(r.code).toBe(1);
    expect(r.out.split('\n')[0]).toBe('FAIL core /healthz: 200, without upload_max and routes_hash (a core older than this check? deploy the core again)');
  });
});

describe('deploy-check: the probe POST (scripts/deploy-post.ts)', () => {
  const server = async (h: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
    const s = http.createServer(h);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`, close: () => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); }) };
  };
  it('with Expect: 100-continue an edge that refuses at once gets none of the body; one that asks for it gets all of it', async () => {
    const seen: number[] = [];
    const s = http.createServer();
    // like the edge: /refuse answers 413 without reading (no 100 Continue), /take asks for the body and reads all of it
    s.on('checkContinue', (req, res) => {
      let n = 0;
      req.on('data', (c) => (n += c.length));
      if (req.url === '/refuse') { res.writeHead(413, { connection: 'close' }); res.end(); setTimeout(() => seen.push(n), 300); return; }
      res.writeContinue();
      req.on('end', () => { seen.push(n); res.writeHead(401); res.end('x'); });
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(s.address() as net.AddressInfo).port}`;
    expect((await post(`${base}/refuse`, 2 * 1024 * 1024, { expectContinue: true })).status).toBe(413);
    expect((await post(`${base}/take`, 2 * 1024 * 1024, { expectContinue: true })).status).toBe(401);
    await new Promise((r) => setTimeout(r, 400));
    expect(seen.sort((a, b) => a - b)).toEqual([0, 2 * 1024 * 1024]);
    await new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); });
  });
  it('a connection that drops before any answer is never an answer: tried once more, then an error', async () => {
    let tries = 0;
    const s = await server((req) => { tries++; req.socket.destroy(); });
    await expect(post(`${s.url}/x`, 2 * 1024 * 1024, { chunked: true, retries: 1 })).rejects.toThrow();
    expect(tries).toBe(2);
    await s.close();
  });
});
