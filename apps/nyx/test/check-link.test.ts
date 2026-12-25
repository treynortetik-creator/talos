// POST /auth/check-link: is a choose-password link still usable? Alive or dead only, nothing used up, set-password's own guards and budget.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { Browser, PUBLIC, startAuth, type Auth } from './oauth-helpers.ts';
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
  it('the handle: the answer depends on the secret alone, as set-password does (a missing, empty or other handle changes nothing); no secret at all is dead', async () => {
    const { secret } = await link('cleo');
    expect(await linkOf({ secret })).toBe('alive');
    expect(await linkOf({ secret, u: '' })).toBe('alive');
    expect(await linkOf({ secret, u: 'ana' })).toBe('alive'); // never an oracle for "which person is this link for"
    expect(await linkOf({ u: 'cleo' })).toBe('dead');
    expect(await linkOf({})).toBe('dead');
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
});

describe('the shared budget with set-password', () => {
  it('dead checks slow the link down for set-password too: after them, set-password on that secret is too_many', async () => {
    const dead = 'Z'.repeat(43);
    for (let i = 0; i < 6; i++) expect(await linkOf({ secret: dead })).toBe('dead'); // the 6th failure starts the window
    expect(await setPw(dead)).toBe('/choose-password?e=too_many');
    const r = await check({ secret: dead });
    expect(r.status).toBe(429); expect(r.json.error.code).toBe('too_many');
  });
});

describe('the guards set-password has', () => {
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
