import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Echo, type Edge, CADDY, EDGE_DIR, raw, readErrLog, readLog, startCaddy, startEcho } from './edge-helpers.ts';
import { capsIn } from './edge-caps.ts';
import { EDGE_ROUTES_HASH } from '../src/edge.ts';

let core: Echo, web: Echo, dev: Edge, prod: Edge;
const env = () => ({ NYX_CORE_ADDR: `127.0.0.1:${core.port}`, NYX_WEB_ADDR: `127.0.0.1:${web.port}`, NYX_EDGE_KEY: 'the-real-edge-key', NYX_PUBLIC_HOST: 'nyx.example.com' });
beforeAll(async () => {
  core = await startEcho('core'); web = await startEcho('web');
  dev = await startCaddy('Caddyfile.dev', env());
  prod = await startCaddy('Caddyfile', env());
});
afterAll(async () => { await dev?.stop(); await prod?.stop(); await core?.close(); await web?.close(); });
const who = async (e: Edge, path: string, o: Parameters<typeof raw>[2] = {}) => {
  const r = await raw(e.port, path, o);
  let j: any = null; try { j = JSON.parse(r.body); } catch { /* not json */ }
  return { ...r, who: j?.who as string | undefined };
};

describe('the public path table', () => {
  const CORE = ['/mcp', '/mcp?x=1', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/authorize?client_id=x',
    '/oauth/consent?req=abc', '/token', '/register', '/revoke', '/auth/google', '/auth/google/callback?code=1', '/hook/chart?since=1', '/auth/password', '/auth/set-password', '/auth/check-link'];
  it('exact paths reach the core, in dev and in production', async () => {
    for (const e of [dev, prod]) for (const p of CORE) expect((await who(e, p, { method: p === '/auth/password' || p === '/auth/set-password' || p === '/auth/check-link' || p === '/token' || p === '/register' || p === '/revoke' ? 'POST' : 'GET' })).who, p).toBe('core');
  });
  it('encoded slashes in the QUERY are fine (a redirect_uri): the path decides', async () => {
    for (const e of [dev, prod]) expect((await who(e, '/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A5%2Fcb&x=%2e%2e%2f')).who).toBe('core');
  });
  it('/auth/sign-out: POST reaches the core, GET does not', async () => {
    expect((await who(prod, '/auth/sign-out', { method: 'POST' })).who).toBe('core');
    expect((await who(prod, '/auth/sign-out')).who).toBe('web');
  });
  it('/api/* is never routed to the core; the web app answers it', async () => {
    for (const p of ['/api', '/api/me', '/api/pages/1', '/API/me', '/api/../mcp']) for (const e of [dev, prod]) expect((await who(e, p)).who, p).toBe('web');
  });
  it('/healthz: the production edge answers it itself (200, JSON, not stored); other spellings go to the web app and nothing reaches the core', async () => {
    const r = await who(prod, '/healthz');
    expect(r.status).toBe(200); expect(r.body).toBe(`{"ok":true,"edge":{"upload_max":209715200,"routes_hash":"${EDGE_ROUTES_HASH}"}}`); expect(r.who).toBeUndefined();
    expect(String(r.headers['content-type'])).toContain('application/json'); expect(r.headers['cache-control']).toBe('no-store');
    for (const p of ['/healthz/', '/HEALTHZ', '/healthz/x']) expect((await who(prod, p)).who, p).toBe('web');
    expect((await who(dev, '/healthz')).who).toBe('web'); // the dev edge has no such answer (it fronts a stand-in web app)
    for (const p of ['//healthz', '/healthz?x=1', '/%68ealthz']) expect((await who(prod, p)).who, p).not.toBe('core'); // never the core, whatever answers
  });
  it('/auth/dev: the dev edge routes it to the core, the production edge does not', async () => {
    expect((await who(dev, '/auth/dev?user=ana')).who).toBe('core');
    expect((await who(prod, '/auth/dev?user=ana')).who).toBe('web');
  });
  it('everything else is the web app', async () => {
    for (const p of ['/', '/sign-in', '/choose-password', '/team', '/page/1', '/dev/token', '/auth', '/auth/', '/oauth', '/oauth/consent/x']) for (const e of [dev, prod]) expect((await who(e, p)).who, p).toBe('web');
  });
  it('encoded slashes, dot segments, double slashes, case and trailing-slash tricks never reach the core (and never skip the table either: they land on the web app)', async () => {
    const before = core.seen.length;
    const tricks = ['//mcp', '/./mcp', '/x/../mcp', '/auth/../mcp', '/%2fmcp', '/%2Fmcp', '/mcp%2f', '/auth%2fpassword', '/oauth%2Fconsent', '/%5cmcp', '/%2e/mcp', '/%2e%2e/mcp', '/MCP', '/Mcp', '/mcp/', '/mcp//', '/AUTHORIZE', '/Authorize',
      '/.well-known/OAuth-Authorization-Server', '/.well-known/oauth-authorization-server/', '/.well-known/../mcp', '/hook/chart/', '/token/', '/auth/google/callback/', '/auth/Google', '/mcp/.', '/mcp/..', '/..%2fmcp', '/mcp%00', '/mcp%20', '/mcp;x', '/auth//password'];
    for (const e of [dev, prod]) for (const p of tricks) {
      const r = await who(e, p, { method: 'POST' });
      expect(r.who, p).not.toBe('core');
    }
    expect(core.seen.length).toBe(before);
  });
});

describe('headers', () => {
  const evil = { forwarded: 'for=6.6.6.6', 'x-forwarded-for': '6.6.6.6', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https', 'x-real-ip': '6.6.6.6', 'nyx-edge-key': 'visitor-key', 'nyx-client-ip': '6.6.6.6', 'nyx-anything': 'x' };
  it('visitor-sent Forwarded, X-Forwarded-*, X-Real-IP and Nyx-* are stripped; towards the core the edge sets its own Nyx-Client-IP and Nyx-Edge-Key', async () => {
    for (const e of [dev, prod]) {
      await who(e, '/authorize?x=1', { headers: { ...evil, host: 'evil.example' } });
      const h = core.last().headers;
      expect(JSON.stringify(h)).not.toContain('6.6.6.6'); expect(JSON.stringify(h)).not.toContain('evil.example'); expect(h['nyx-anything']).toBeUndefined();
      expect(h['nyx-edge-key']).toBe('the-real-edge-key'); expect(h['nyx-client-ip']).toBe('127.0.0.1'); expect(h.forwarded).toBeUndefined();
      expect(h.host).toBe('nyx.example.com'); // Host is the public name, never the visitor's
      await who(e, '/team', { headers: evil });
      const w = web.last().headers;
      expect(JSON.stringify(w)).not.toContain('6.6.6.6'); expect(w['nyx-edge-key']).toBeUndefined(); expect(w['nyx-client-ip']).toBeUndefined(); expect(w['nyx-anything']).toBeUndefined();
    }
  });
  it('cookies: forwarded on /authorize, /oauth/consent and /auth/*; never on /mcp, /token, /register, /revoke, /.well-known and /hook/chart; core Set-Cookie dropped there', async () => {
    for (const p of ['/authorize', '/oauth/consent', '/auth/google/callback']) { await who(prod, p, { headers: { cookie: 'nyx_dev=1' } }); expect(core.last().headers.cookie, p).toBe('nyx_dev=1'); }
    for (const p of ['/mcp', '/token', '/register', '/revoke', '/.well-known/oauth-authorization-server', '/hook/chart']) {
      const r = await who(prod, p, { headers: { cookie: 'nyx_dev=1', authorization: 'Bearer abc' } });
      expect(core.last().headers.cookie, p).toBeUndefined(); expect(core.last().headers.authorization).toBe('Bearer abc');
      expect(r.headers['set-cookie'], p).toBeUndefined();
    }
  });
  it('production adds HSTS and nothing else; dev adds nothing; the core\'s own headers pass unchanged', async () => {
    const p = await who(prod, '/token', { method: 'POST' }); const d = await who(dev, '/token', { method: 'POST' });
    expect(p.headers['strict-transport-security']).toMatch(/^max-age=\d+/); expect(d.headers['strict-transport-security']).toBeUndefined();
    const direct = await new Promise<http.IncomingHttpHeaders>((res) => http.get({ host: '127.0.0.1', port: core.port, path: '/x' }, (r) => { r.resume(); res(r.headers); }));
    const allowed = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'strict-transport-security', 'set-cookie']);
    for (const h of [p.headers, d.headers]) for (const k of Object.keys(h)) if (!allowed.has(k)) expect(Object.keys(direct), k).toContain(k);
    expect(p.headers.server).toBeUndefined();
  });
  it('production: X-Forwarded-For is believed only from the configured proxy range', async () => {
    await who(prod, '/authorize', { headers: { 'x-forwarded-for': '6.6.6.6' } });
    expect(core.last().headers['nyx-client-ip']).toBe('127.0.0.1');
    const trusting = await startCaddy('Caddyfile', { ...env(), NYX_TRUSTED_PROXIES: '127.0.0.1/32' });
    try { await who(trusting, '/authorize', { headers: { 'x-forwarded-for': '203.0.113.9' } }); expect(core.last().headers['nyx-client-ip']).toBe('203.0.113.9'); } finally { await trusting.stop(); }
  });
  it('NYX_CLIENT_IP_FROM=x-real-ip: the core sees the X-Real-IP value (and never the visitor\'s Nyx-Client-IP); switch off: X-Real-IP is ignored', async () => {
    // Switch off (the default, `prod`): a visitor X-Real-IP and Nyx-Client-IP change nothing.
    await who(prod, '/authorize', { headers: { 'x-real-ip': '203.0.113.7', 'nyx-client-ip': '6.6.6.6' } });
    expect(core.last().headers['nyx-client-ip']).toBe('127.0.0.1');
    const real = await startCaddy('Caddyfile', { ...env(), NYX_CLIENT_IP_FROM: 'x-real-ip' });
    try {
      for (const p of ['/authorize', '/auth/password', '/mcp']) {
        await who(real, p, { method: p === '/authorize' ? 'GET' : 'POST', headers: { 'x-real-ip': '203.0.113.7', 'nyx-client-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6' } });
        const h = core.last().headers;
        expect(h['nyx-client-ip'], p).toBe('203.0.113.7'); expect(h['x-real-ip'], p).toBeUndefined(); expect(h['x-forwarded-for'], p).toBeUndefined(); expect(JSON.stringify(h), p).not.toContain('6.6.6.6');
      }
      await who(real, '/authorize', { headers: { 'x-real-ip': '2001:db8::7' } }); expect(core.last().headers['nyx-client-ip']).toBe('2001:db8::7');
      // Missing or not an address: the peer, never looser than the default.
      for (const v of [undefined, 'not an ip', '1.2.3.4, 5.6.7.8', '203.0.113.7\\x']) {
        await who(real, '/authorize', { headers: v === undefined ? {} : { 'x-real-ip': v } });
        expect(core.last().headers['nyx-client-ip'], String(v)).toBe('127.0.0.1');
      }
      await who(real, '/team', { headers: { 'x-real-ip': '203.0.113.7' } });
      expect(web.last().headers['nyx-client-ip']).toBeUndefined(); expect(web.last().headers['x-real-ip']).toBeUndefined();
    } finally { await real.stop(); }
  });
});

describe('body limits', () => {
  it('Caddy reads every cap in the configs as the drift test reads it (test/edge-limits.test.ts: plain bytes, none missed)', () => {
    const text = (f: string) => readFileSync(join(EDGE_DIR, f), 'utf8');
    for (const f of ['Caddyfile', 'Caddyfile.dev'] as const) {
      const json = execFileSync(CADDY, ['adapt', '--config', join(EDGE_DIR, f), '--adapter', 'caddyfile'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const caddy = [...json.matchAll(/"max_size":(\d+)/g)].map((m) => Number(m[1])).sort((x, y) => x - y);
      const ours = [...capsIn(text('routes.caddy')).sizes, ...capsIn(text(f)).sizes].sort((x, y) => x - y);
      expect(caddy, f).toEqual(ours);
      expect(caddy.length, f).toBeGreaterThanOrEqual(4);
    }
  });
  it('1 MB overall, 4 KB on the two password posts (the core never sees the oversize body)', async () => {
    const big = 'x'.repeat(1_048_577);
    expect((await who(prod, '/token', { method: 'POST', body: big, headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(413);
    expect((await who(prod, '/team', { method: 'POST', body: big })).status).toBe(413);
    const n = core.seen.length;
    for (const p of ['/auth/password', '/auth/set-password', '/auth/check-link']) expect((await who(prod, p, { method: 'POST', body: 'a=' + 'x'.repeat(4200), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, p).toBe(413);
    expect(core.seen.length).toBe(n);
    expect((await who(prod, '/auth/password', { method: 'POST', body: 'a=' + 'x'.repeat(3000), headers: { 'content-type': 'application/x-www-form-urlencoded' } })).who).toBe('core');
    expect((await who(prod, '/token', { method: 'POST', body: 'x'.repeat(500_000) })).who).toBe('core');
  });
});

describe('body limits: 2 MB, declared or chunked', () => {
  const TOKEN = `${'3f1c2b9e-77a4-4d51-9a4e-2f0b7c1d8e55'}.${'A'.repeat(43)}`;
  const MB2 = 2 * 1024 * 1024;
  /** POST `size` bytes with the given headers (no content-length header: chunked); the first answer wins, even if the edge hangs up mid-body. */
  const send = (port: number, path: string, size: number, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (x) => { let b = ''; x.on('data', (c) => (b += c)); x.on('end', () => resolve({ status: x.statusCode!, body: b })); x.on('error', () => resolve({ status: x.statusCode!, body: b })); });
    let answered = false; r.on('response', () => { answered = true; }); r.on('error', (e) => { if (!answered) reject(e); });
    const chunk = Buffer.alloc(64 * 1024); let sent = 0;
    const pump = () => { while (sent < size && !r.destroyed) { const n = Math.min(chunk.length, size - sent); sent += n; if (!r.write(chunk.subarray(0, n))) return void r.once('drain', pump); } if (!r.destroyed) r.end(); };
    pump();
  });
  let early: http.Server; let edgeEarly: Edge;
  beforeAll(async () => {
    // an upstream that answers before it reads a byte of the body (as the core does for a bad upload token, and the web app for a missing Origin)
    early = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"who":"early"}'); req.resume(); });
    await new Promise<void>((r) => early.listen(0, '127.0.0.1', r));
    const port = (early.address() as import('node:net').AddressInfo).port;
    edgeEarly = await startCaddy('Caddyfile', { ...env(), NYX_CORE_ADDR: `127.0.0.1:${port}`, NYX_WEB_ADDR: `127.0.0.1:${port}` });
  });
  afterAll(async () => { await edgeEarly?.stop(); early?.closeAllConnections(); early?.close(); });
  it('a declared 2 MB body passes on both upload paths, to the right upstream, in dev and in production', async () => {
    for (const e of [dev, prod]) {
      for (const [p, to] of [[`/upload/import/${TOKEN}`, 'core'], ['/import/upload', 'web']] as const) {
        const r = await send(e.port, p, MB2, { 'content-length': String(MB2) });
        expect(r.status, p).toBe(200); expect(JSON.parse(r.body).who, p).toBe(to);
      }
    }
  });
  it('a declared 2 MB body anywhere else is 413 before an upstream sees it, even one that answers without reading (leading zeros too)', async () => {
    for (const e of [dev, prod, edgeEarly]) for (const len of [String(MB2), '0000000000000002097152']) for (const p of ['/x', '/import/upload?x=1', `/upload/import/${TOKEN}/`, '/token']) {
      const r = await send(e.port, p, MB2, { 'content-length': len });
      expect(r.status, `${p} ${len}`).toBe(413); expect(r.body, p).toBe('');
    }
  });
  it('a chunked 2 MB body anywhere else is cut at 1 MB as it is read (413 from the edge, not the upstream)', async () => {
    for (const e of [dev, prod]) for (const p of ['/x', '/import/upload?x=1', '/token']) {
      const r = await send(e.port, p, MB2);
      expect(r.status, p).toBe(413); expect(r.body, p).toBe('');
    }
    // and on the upload paths a chunked 2 MB body passes
    for (const e of [dev, prod]) expect((await send(e.port, '/import/upload', MB2)).status).toBe(200);
  });
});

describe('/mcp streaming', () => {
  it('a long response arrives as it is written (no buffering)', async () => {
    core.onRequest = (req, res) => {
      if (req.url !== '/mcp') return false;
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '22' }); res.write('data: one\n\n'); // a known length, so only flush_interval -1 makes the first part arrive early
      setTimeout(() => { res.write('data: two\n\n'); res.end(); }, 1500);
      return true;
    };
    try {
      const t0 = Date.now(); const stamps: [string, number][] = [];
      await new Promise<void>((res, rej) => {
        http.get({ host: '127.0.0.1', port: prod.port, path: '/mcp' }, (r) => { r.on('data', (c) => stamps.push([String(c), Date.now() - t0])); r.on('end', res); }).on('error', rej);
      });
      expect(stamps[0][0]).toContain('one'); expect(stamps[0][1]).toBeLessThan(1000);
      expect(stamps.map((s) => s[0]).join('')).toContain('two');
    } finally { core.onRequest = undefined; }
  });
  it('a client that drops mid-response: the upstream sees the close, nothing hangs', async () => {
    let closed: Promise<void>;
    let resolveClosed!: () => void; closed = new Promise((r) => (resolveClosed = r));
    core.onRequest = (req, res) => {
      if (req.url !== '/mcp') return false;
      res.writeHead(200, { 'content-type': 'application/json' }); res.write('data: one\n\n');
      const iv = setInterval(() => res.write(': ping\n\n'), 100);
      res.on('close', () => { clearInterval(iv); resolveClosed(); });
      return true;
    };
    try {
      await new Promise<void>((res, rej) => {
        const r = http.get({ host: '127.0.0.1', port: prod.port, path: '/mcp' }, (x) => { x.once('data', () => { r.destroy(); res(); }); });
        r.on('error', () => {}); setTimeout(() => rej(new Error('no first chunk')), 3000);
      });
      await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error('upstream never saw the drop')), 4000))]);
      expect((await who(prod, '/token', { method: 'POST' })).who).toBe('core'); // still serving
    } finally { core.onRequest = undefined; }
  });
});

describe('logs', () => {
  it('no query strings, no cookies, no authorization, no headers at all', async () => {
    await who(dev, '/authorize?code=SECRETCODE123&state=SECRETSTATE', { headers: { cookie: 'nyx_dev=SECRETCOOKIE', authorization: 'Bearer SECRETBEARER' } });
    await who(dev, '/auth/google/callback?code=SECRETCODE456', { headers: { cookie: 'nyx_dev_login=SECRETLOGIN' } });
    await who(dev, '/mcp', { method: 'POST', headers: { authorization: 'Bearer SECRETBEARER2' } });
    await new Promise((r) => setTimeout(r, 500));
    const log = readLog(dev);
    expect(log).toContain('/authorize');
    for (const s of ['SECRETCODE', 'SECRETSTATE', 'SECRETCOOKIE', 'SECRETBEARER', 'SECRETLOGIN', 'core_cookie', 'cookie', 'Cookie']) expect(log, s).not.toContain(s);
  });
});

describe('Caddy\'s own error log (upstream down)', () => {
  it('writes no query strings, cookies or authorization for /authorize, /auth/* and /oauth/consent, and does not autosave its config', async () => {
    const down = await startCaddy('Caddyfile.dev', { ...env(), NYX_CORE_ADDR: '127.0.0.1:1' });
    try {
      for (const p of ['/authorize?state=SECRETSTATE&code_challenge=SECRETCHAL', '/auth/google/callback?code=SECRETCODE9', '/oauth/consent?req=SECRETREQ1234567890123']) {
        const r = await raw(down.port, p, { headers: { cookie: 'nyx_dev=SECRETCOOKIE', authorization: 'Bearer SECRETBEARER' } });
        expect(r.status, p).toBe(502);
      }
      await new Promise((r) => setTimeout(r, 500));
      const err = readErrLog(down) + readLog(down);
      expect(err.length).toBeGreaterThan(0); expect(err).toMatch(/dial|502|connection refused/i); // the failure itself was logged
      for (const s of ['SECRETSTATE', 'SECRETCHAL', 'SECRETCODE', 'SECRETCOOKIE', 'SECRETBEARER', 'SECRETREQ']) expect(err, s).not.toContain(s);
      expect(existsSync(join(dirname(down.log), 'caddy', 'autosave.json'))).toBe(false);
    } finally { await down.stop(); }
  });
});
