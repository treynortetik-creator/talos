// POST /auth/check-link: is a choose-password link still usable? Alive or dead only, nothing used up, set-password's own guards and budget.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { Browser, PUBLIC, startAuth, type Auth } from './oauth-helpers.ts';
import { type Edge, raw, readErrLog, readLog, startCaddy } from './edge-helpers.ts';
import { runAdmin } from '../src/admin.ts';
import { createNyxServer } from '../src/server.ts';
import { DevTokenAuth } from '../src/auth.ts';
import { FakeClock } from '../src/clock.ts';
import { COOKIE_KEY, KEYS } from './oauth-helpers.ts';

let db: TestDb; let w: World; let a: Auth;
const PW = 'correct horse battery staple';
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); a = await startAuth(db); });
afterAll(async () => { await a.close(); await db.drop(); });
// Each test starts in a fresh global window and with no link slowed down from an earlier one.
beforeEach(() => { a.clock.advance(120_000); });

const link = async (h: string) => { const l = await runAdmin(db.admin, ['set-password-link', h], { publicUrl: PUBLIC }); return { l, secret: /#s=([^&]+)&u=/.exec(l)![1] }; };
const check = (form: Record<string, string>, o: { origin?: string | null } = {}) => new Browser(a.base).post('/auth/check-link', form, o);
// The whole answer is {link}: never a reason (used, expired, unknown) beside it.
const linkOf = async (form: Record<string, string>) => { const r = await check(form); expect(r.status).toBe(200); expect(Object.keys(r.json)).toEqual(['link']); return r.json.link as string; };
const setPw = async (secret: string, password = PW) => (await new Browser(a.base).post('/auth/set-password', { secret, password })).location;
const linkRow = async (userId: string) => (await db.admin.query('select used_at, expires_at from nyx.password_links where user_id = $1', [userId])).rows;

describe('POST /auth/check-link answers alive or dead', () => {
  it('a fresh link is alive; the answer is JSON, not stored, and sets no cookie', async () => {
    const { secret } = await link('ana');
    const r = await check({ secret, u: 'ana' });
    expect(r.status).toBe(200); expect(r.json).toEqual({ link: 'alive' });
    expect(r.headers.get('content-type')).toMatch(/^application\/json/); expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.getSetCookie()).toEqual([]);
  });
  it('a used link is dead', async () => {
    const { secret } = await link('ana');
    expect(await setPw(secret)).toBe('/');
    expect(await linkOf({ secret, u: 'ana' })).toBe('dead');
  });
  it('an expired link is dead', async () => {
    const { secret } = await link('ben');
    await db.admin.query(`update nyx.password_links set expires_at = now() - interval '1 second' where user_id = $1`, [w.ben]);
    expect(await linkOf({ secret, u: 'ben' })).toBe('dead');
  });
  it('a superseded link (a newer one was made) is dead; the newer one is alive', async () => {
    const one = await link('cleo'); const two = await link('cleo');
    expect(await linkOf({ secret: one.secret, u: 'cleo' })).toBe('dead');
    expect(await linkOf({ secret: two.secret, u: 'cleo' })).toBe('alive');
  });
  it('a link whose person was disabled after it was made is dead', async () => {
    const { secret } = await link('ana');
    await db.admin.query('update nyx.users set disabled = true where id = $1', [w.ana]);
    try { expect(await linkOf({ secret, u: 'ana' })).toBe('dead'); } finally { await db.admin.query('update nyx.users set disabled = false where id = $1', [w.ana]); }
  });
  it('a cut link (the secret shortened, lengthened or mangled) is dead, and so is garbage', async () => {
    const { secret } = await link('ben');
    for (const s of [secret.slice(0, 42), secret.slice(0, 20), secret + 'A', secret.slice(0, 42) + (secret[42] === 'A' ? 'B' : 'A'), '', 'x', 'A'.repeat(43), 'a'.repeat(500), secret + '&u=ben'])
      expect(await linkOf({ secret: s, u: 'ben' }), s).toBe('dead');
    expect(await linkOf({ secret, u: 'ben' })).toBe('alive'); // the real one is untouched by all that
  });
  it('the handle: the answer depends on the secret alone, as set-password does (a missing, empty or other handle changes nothing); no secret at all is dead', async () => {
    const { secret } = await link('cleo');
    expect(await linkOf({ secret })).toBe('alive');
    expect(await linkOf({ secret, u: '' })).toBe('alive');
    expect(await linkOf({ secret, u: 'ana' })).toBe('alive'); // never an oracle for "which person is this link for"
    expect(await linkOf({ u: 'cleo' })).toBe('dead');
    expect(await linkOf({})).toBe('dead');
  });
  it('one secret per request: a second secret field is ignored, the first decides', async () => {
    const dead = 'Q'.repeat(43); const { secret } = await link('ana');
    const r = await new Browser(a.base).req('POST', '/auth/check-link', { raw: `secret=${dead}&secret=${secret}` });
    expect(r.json).toEqual({ link: 'dead' });
    const r2 = await new Browser(a.base).req('POST', '/auth/check-link', { raw: `secret=${secret}&secret=${dead}` });
    expect(r2.json).toEqual({ link: 'alive' });
  });
});

describe('check-link consumes nothing', () => {
  it('check, check, then set-password still works: the row is unchanged by the checks, no session is made', async () => {
    const { secret } = await link('ben');
    const before = await linkRow(w.ben);
    const sessions = async () => Number((await db.admin.query('select count(*) from nyx.sessions where user_id = $1', [w.ben])).rows[0].count);
    const s0 = await sessions();
    for (let i = 0; i < 2; i++) expect(await linkOf({ secret, u: 'ben' })).toBe('alive');
    expect(await linkRow(w.ben)).toEqual(before); // not used, expiry not moved
    expect(await sessions()).toBe(s0);
    expect(await setPw(secret)).toBe('/');
    expect(await linkOf({ secret, u: 'ben' })).toBe('dead');
  });
  it('checking a live link many times does not slow that link down', async () => {
    const { secret } = await link('cleo');
    for (let i = 0; i < 12; i++) expect(await linkOf({ secret })).toBe('alive');
    expect(await setPw(secret)).toBe('/');
  });
});

describe('the shared budget with set-password', () => {
  it('dead checks slow the link down for set-password too: after them, set-password on that secret is too_many', async () => {
    const dead = 'Z'.repeat(43);
    for (let i = 0; i < 6; i++) expect(await linkOf({ secret: dead })).toBe('dead'); // the 6th failure starts the window
    expect(await setPw(dead)).toBe('/choose-password?e=too_many');
    const r = await check({ secret: dead });
    expect(r.status).toBe(429); expect(r.json.error.code).toBe('too_many');
  });
  it('dead set-password tries slow down check-link on that secret the same way', async () => {
    const dead = 'Y'.repeat(43);
    for (let i = 0; i < 6; i++) expect(await setPw(dead)).toBe('/choose-password?e=link_dead');
    expect((await check({ secret: dead })).status).toBe(429);
  });
  it('N checks fill the global window: then a set-password with a live link is too_many, until the window passes', async () => {
    const { secret } = await link('ana');
    let first429 = -1;
    for (let i = 0; i < 45; i++) { const r = await check({ secret }); if (r.status === 429 && first429 < 0) first429 = i; }
    expect(first429).toBe(40); // the limiter's global attempts per window, the same number set-password gets
    expect(await setPw(secret)).toBe('/choose-password?e=too_many');
    expect(await linkRow(w.ana)).toEqual([expect.objectContaining({ used_at: null })]); // refused before the link was touched
    a.clock.advance(10_000);
    expect(await setPw(secret)).toBe('/');
  });
  it('and the other way: set-password tries fill the same window for check-link', async () => {
    for (let i = 0; i < 40; i++) await setPw('X'.repeat(30) + String(i).padStart(13, '0'), PW);
    expect((await check({ secret: 'W'.repeat(43) })).status).toBe(429);
  });
});

describe('the guards set-password has', () => {
  it('Origin: missing, null, foreign or a near miss is 403, and nothing is counted against the link', async () => {
    const { secret } = await link('cleo');
    for (const origin of [null, 'null', 'http://evil.example', `${PUBLIC}/`, 'http://localhost:43940']) {
      const r = await check({ secret }, { origin });
      expect(r.status, String(origin)).toBe(403); expect(r.text).toBe('Forbidden'); expect(r.json).toBeNull();
    }
    expect(await linkOf({ secret })).toBe('alive');
  });
  it('POST only; urlencoded only (JSON is 415, as for set-password); 4 KB body cap', async () => {
    const b = new Browser(a.base);
    expect((await b.get('/auth/check-link')).status).toBe(405);
    expect((await b.req('POST', '/auth/check-link', { raw: '{"secret":"x"}', ct: 'application/json' })).status).toBe(415);
    expect((await b.req('POST', '/auth/check-link', { raw: 'secret=' + 'x'.repeat(5000) })).status).toBe(413);
  });
  it('the secret and its hash are never in a log line, an error or the audit table', async () => {
    const lines: unknown[] = [];
    const clock = new FakeClock(Date.UTC(2031, 5, 1, 12, 0, 0)); const dev = new DevTokenAuth(Buffer.from('test-only-key-test-only-key-test-only'));
    const srv = createNyxServer({ pool: db.app, verifier: dev, dev: { auth: dev, enabled: true }, publicUrl: PUBLIC, nodeEnv: 'test', clock, keyring: KEYS, cookieKey: COOKIE_KEY, log: (l) => lines.push(l) });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {}); const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { secret } = await link('ana');
      const hash = (await db.admin.query('select encode(secret_hash, \'hex\') as h, encode(secret_hash, \'base64\') as b from nyx.password_links where user_id = $1', [w.ana])).rows[0];
      const b = new Browser(base);
      for (const s of [secret, secret.slice(0, 40), secret + 'x']) await b.post('/auth/check-link', { secret: s, u: 'ana' });
      await b.post('/auth/check-link', { secret }, { origin: 'http://evil.example' });
      await b.req('POST', '/auth/check-link', { raw: 'secret=' + secret + '&pad=' + 'x'.repeat(5000) });
      await b.req('POST', `/auth/check-link?secret=${secret}`, { raw: 'secret=' + secret }); // even a secret put in the query by mistake
      const seen = JSON.stringify([lines, err.mock.calls, log.mock.calls, (await db.admin.query('select * from nyx.audit_log')).rows]);
      expect(lines.length).toBeGreaterThanOrEqual(6); // the request log really ran
      expect(lines).toContainEqual(expect.objectContaining({ path: '/auth/check-link', status: 200 }));
      for (const x of [secret, secret.slice(0, 40), hash.h, hash.b]) expect(seen).not.toContain(x);
    } finally { err.mockRestore(); log.mockRestore(); await new Promise((r) => srv.close(r)); }
  });
});

describe('through the real edge', () => {
  let core: http.Server; let prod: Edge; let dev: Edge;
  beforeAll(async () => {
    const clock = new FakeClock(Date.UTC(2031, 5, 1, 12, 0, 0)); const auth = new DevTokenAuth(Buffer.from('test-only-key-test-only-key-test-only'));
    core = createNyxServer({ pool: db.app, verifier: auth, dev: { auth, enabled: false }, publicUrl: PUBLIC, nodeEnv: 'test', clock, keyring: KEYS, cookieKey: COOKIE_KEY, edgeKey: 'the-real-edge-key' });
    await new Promise<void>((r) => core.listen(0, '127.0.0.1', r));
    const env = { NYX_CORE_ADDR: `127.0.0.1:${(core.address() as { port: number }).port}`, NYX_WEB_ADDR: '127.0.0.1:9', NYX_EDGE_KEY: 'the-real-edge-key', NYX_PUBLIC_HOST: '127.0.0.1:43940' };
    prod = await startCaddy('Caddyfile', env); dev = await startCaddy('Caddyfile.dev', env);
  });
  afterAll(async () => { await prod?.stop(); await dev?.stop(); core?.closeAllConnections(); await new Promise((r) => core?.close(r)); });
  const post = (e: Edge, body: string, headers: Record<string, string> = {}) =>
    raw(e.port, '/auth/check-link', { method: 'POST', body, headers: { origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)), ...headers } });
  it('the edge sends it to the core (dev and production): alive, dead, the Origin check, and the 4 KB cap at the edge', async () => {
    for (const e of [prod, dev]) {
      const { secret } = await link('ben');
      const alive = await post(e, `secret=${secret}&u=ben`);
      expect(alive.status).toBe(200); expect(JSON.parse(alive.body)).toEqual({ link: 'alive' });
      expect(JSON.parse((await post(e, `secret=${secret.slice(0, 30)}&u=ben`)).body)).toEqual({ link: 'dead' });
      expect((await post(e, `secret=${secret}`, { origin: 'http://evil.example' })).status).toBe(403);
      expect((await post(e, 'secret=' + 'x'.repeat(4200))).status).toBe(413);
      // a path trick never reaches the core's handler: it goes to the web app (here nothing listens, so the edge answers 502)
      expect((await raw(e.port, '/auth/check-link/', { method: 'POST', body: `secret=${secret}`, headers: { origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(502);
      expect((await raw(e.port, '/auth%2fcheck-link', { method: 'POST', body: `secret=${secret}`, headers: { origin: PUBLIC, 'content-type': 'application/x-www-form-urlencoded' } })).status).toBe(502);
      expect(await linkOf({ secret })).toBe('alive'); // still unused
      const logs = readLog(e) + readErrLog(e);
      expect(logs).toContain('/auth/check-link');
      expect(logs).not.toContain(secret); expect(logs).not.toContain(secret.slice(0, 30));
    }
  });
});
