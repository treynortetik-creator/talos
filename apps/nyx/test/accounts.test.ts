import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createTestDb, seedWorld, type TestDb, type World } from './helpers.ts';
import { Browser, PUBLIC, setPassword, startAuth, type Auth } from './oauth-helpers.ts';
import { runAdmin } from '../src/admin.ts';
import { verifyPassword, hashPassword, passwordProblem } from '../src/passwords.ts';

let db: TestDb; let w: World; let a: Auth;
const PW = 'correct horse battery staple';
beforeAll(async () => { db = await createTestDb(); w = await seedWorld(db); a = await startAuth(db); });
afterAll(async () => { await a.close(); await db.drop(); });
const link = async (h: string) => { const l = await runAdmin(db.admin, ['set-password-link', h], { publicUrl: PUBLIC }); return { l, secret: /#s=([^&]+)&/.exec(l)![1] }; };
const median = (xs: number[]) => [...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)];

describe('set-password-link and /auth/set-password', () => {
  it('prints /choose-password#s=<secret>&u=<handle>; refuses unknown and disabled handles; audits without the secret', async () => {
    const { l, secret } = await link('ana');
    expect(l).toMatch(/^http:\/\/127\.0\.0\.1:43940\/choose-password#s=[A-Za-z0-9_-]{43}&u=ana$/);
    await expect(runAdmin(db.admin, ['set-password-link', 'nobody'])).rejects.toThrow(/no such user/);
    await expect(runAdmin(db.admin, ['set-password-link', 'dev'])).rejects.toThrow(/disabled/);
    const audit = JSON.stringify((await db.admin.query(`select detail from nyx.audit_log where action = 'admin_set_password_link'`)).rows);
    expect(audit).not.toContain(secret);
    const stored = (await db.admin.query('select secret_hash from nyx.password_links')).rows.map((r) => Buffer.from(r.secret_hash).toString('latin1'));
    expect(stored.some((x) => x.includes(secret))).toBe(false); // only a hash is stored
  });
  it('sets the password once, sets the cookie, 303 to /; the hash is argon2id with the pinned parameters', async () => {
    const { secret } = await link('ben');
    const b = new Browser(a.base);
    const r = await b.post('/auth/set-password', { secret, password: PW });
    expect(r.status).toBe(303); expect(r.location).toBe('/');
    expect(b.jar.get('nyx_dev')).toBeTruthy();
    const h = (await db.admin.query('select password_hash from nyx.credentials where user_id = $1', [w.ben])).rows[0].password_hash as string;
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(h).not.toContain(PW);
    expect(await verifyPassword(PW, h)).toBe(true); expect(await verifyPassword(PW + 'x', h)).toBe(false);
  });
  it('a used link is link_dead', async () => {
    const { secret } = await link('ana');
    expect((await new Browser(a.base).post('/auth/set-password', { secret, password: PW })).location).toBe('/');
    expect((await new Browser(a.base).post('/auth/set-password', { secret, password: PW + '2' })).location).toBe('/choose-password?e=link_dead');
  });
  it('an expired link is link_dead (72 hours, by the stored time)', async () => {
    const { secret } = await link('ana');
    const exp = (await db.admin.query(`select extract(epoch from expires_at - created_at) as s from nyx.password_links order by created_at desc limit 1`)).rows[0].s;
    expect(Number(exp)).toBe(72 * 3600);
    await db.admin.query(`update nyx.password_links set expires_at = now() - interval '1 second'`);
    expect((await new Browser(a.base).post('/auth/set-password', { secret, password: PW })).location).toBe('/choose-password?e=link_dead');
  });
  it('a newer link kills the older one', async () => {
    const one = await link('ana'); const two = await link('ana');
    expect((await new Browser(a.base).post('/auth/set-password', { secret: one.secret, password: PW })).location).toBe('/choose-password?e=link_dead');
    expect((await new Browser(a.base).post('/auth/set-password', { secret: two.secret, password: PW })).location).toBe('/');
  });
  it('a link for a person disabled after it was made is link_dead; garbage secrets too', async () => {
    const { secret } = await link('ana');
    await db.admin.query(`update nyx.users set disabled = true where id = $1`, [w.ana]);
    try { expect((await new Browser(a.base).post('/auth/set-password', { secret, password: PW })).location).toBe('/choose-password?e=link_dead'); }
    finally { await db.admin.query(`update nyx.users set disabled = false where id = $1`, [w.ana]); }
    for (const s of ['', 'x', 'A'.repeat(43), 'a'.repeat(500)]) expect((await new Browser(a.base).post('/auth/set-password', { secret: s, password: PW })).location, s).toBe('/choose-password?e=link_dead');
  });
  it('password rules: too_short, too_long (no hash run), too_common; the link survives a refusal; NFC before counting', async () => {
    const { secret } = await link('ana');
    const to = async (password: string) => (await new Browser(a.base).post('/auth/set-password', { secret, password })).location;
    expect(await to('short')).toBe('/choose-password?e=too_short');
    expect(await to('a'.repeat(11))).toBe('/choose-password?e=too_short');
    expect(await to('x'.repeat(257))).toBe('/choose-password?e=too_long');
    expect(await to('password1234')).toBe('/choose-password?e=too_common');
    expect(await to('PASSWORD1234')).toBe('/choose-password?e=too_common');
    // 12 code points, but only after NFC: 11 composed + "e" + combining acute = 12 code points as written, 12 composed? use e+U+0301 pairs
    const decomposed = 'é'.repeat(6); // 12 code points as typed, 6 after NFC
    expect(await to(decomposed)).toBe('/choose-password?e=too_short');
    expect(await to('é'.repeat(256))).toBe('/'); // 256 code points: accepted (and consumes the link)
  });
  it('NFC: the same password typed composed or decomposed signs in', async () => {
    const { secret } = await link('cleo');
    const pw = 'café au lait 2031';
    await new Browser(a.base).post('/auth/set-password', { secret, password: pw });
    const r = await new Browser(a.base).post('/auth/password', { username: 'cleo', password: 'café au lait 2031' });
    expect(r.location).toBe('/');
  });
  it('setting a password ends the person\'s other sessions', async () => {
    const old = new Browser(a.base); await old.get('/auth/dev?user=ben');
    expect((await old.get('/api/me')).status).toBe(200);
    await setPassword(a, db, 'ben', 'another long password 77');
    expect((await old.get('/api/me')).status).toBe(401);
  });
  it('a password never appears in logs, errors or the audit table', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {}); const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secretPw = 'tell nobody this phrase 1234';
    const { secret } = await link('ana');
    await new Browser(a.base).post('/auth/set-password', { secret, password: secretPw });
    await new Browser(a.base).post('/auth/password', { username: 'ana', password: secretPw + 'wrong' });
    await new Browser(a.base).post('/auth/password', { username: 'ana', password: secretPw });
    const seen = JSON.stringify([spy.mock.calls, log.mock.calls]);
    spy.mockRestore(); log.mockRestore();
    expect(seen).not.toContain(secretPw); expect(seen).not.toContain(secret);
    const audit = JSON.stringify((await db.admin.query('select * from nyx.audit_log')).rows);
    expect(audit).not.toContain(secretPw); expect(audit).not.toContain(secret);
  });
});

describe('POST /auth/password', () => {
  beforeAll(async () => { await setPassword(a, db, 'ana', PW); });
  it('right password: cookie, 303 to a validated return_to; a bad return_to lands on /', async () => {
    const b = new Browser(a.base);
    const r = await b.post('/auth/password', { username: 'ana', password: PW, return_to: '/team' });
    expect(r.status).toBe(303); expect(r.location).toBe('/team');
    const sc = r.headers.getSetCookie()[0];
    expect(sc).toMatch(/^nyx_dev=/); expect(sc).toMatch(/HttpOnly/); expect(sc).toMatch(/SameSite=Lax/);
    expect((await b.get('/api/me')).status).toBe(200);
    for (const bad of ['//evil.example', 'https://evil.example', '/%2fevil', '/x\\y']) expect((await new Browser(a.base).post('/auth/password', { username: 'ana', password: PW, return_to: bad })).location, bad).toBe('/');
  });
  it('wrong password and unknown name: the same answer', async () => {
    const wrong = await new Browser(a.base).post('/auth/password', { username: 'ana', password: 'nope nope nope nope' });
    const none = await new Browser(a.base).post('/auth/password', { username: 'ghost', password: 'nope nope nope nope' });
    const googleOnly = await new Browser(a.base).post('/auth/password', { username: 'dev', password: 'nope nope nope nope' });
    for (const r of [wrong, none, googleOnly]) { expect(r.status).toBe(303); expect(r.location).toBe('/sign-in?e=no_match'); expect(r.headers.getSetCookie()).toEqual([]); }
  });
  it('over 256 code points: too_long, the same for any name, no hash run', async () => {
    const t0 = performance.now();
    const rs = await Promise.all(['ana', 'ghost'].map((u) => new Browser(a.base).post('/auth/password', { username: u, password: 'x'.repeat(300) })));
    expect(performance.now() - t0).toBeLessThan(200);
    for (const r of rs) expect(r.location).toBe('/sign-in?e=too_long');
  });
  it('timing parity: an unknown name costs the same as a wrong password (statistical bound)', async () => {
    const known: number[] = [], unknown: number[] = [];
    for (let i = 0; i < 14; i++) {
      for (const [u, arr] of [['ana', known], [`ghost${i}`, unknown]] as const) {
        const t = performance.now(); await new Browser(a.base).post('/auth/password', { username: u, password: 'wrong wrong wrong ' + i }); arr.push(performance.now() - t);
      }
      a.clock.advance(60_000); // keep the slow-down out of the way
    }
    const ratio = median(unknown) / median(known);
    expect(ratio).toBeGreaterThan(0.7); expect(ratio).toBeLessThan(1.4);
    expect(median(unknown)).toBeGreaterThan(10); // a hash really ran
  });
  it('Origin: missing, null or foreign is 403 with nothing changed; the sign-in form post from the right Origin works', async () => {
    for (const origin of [null, 'null', 'http://evil.example', `${PUBLIC}/`, 'http://localhost:43940']) {
      const b = new Browser(a.base);
      const r = await b.post('/auth/password', { username: 'ana', password: PW }, { origin });
      expect(r.status, String(origin)).toBe(403); expect(r.headers.getSetCookie()).toEqual([]);
    }
    const { secret } = await link('cleo');
    for (const origin of [null, 'null', 'http://evil.example']) expect((await new Browser(a.base).post('/auth/set-password', { secret, password: PW }, { origin })).status).toBe(403);
    expect((await db.admin.query('select count(*) from nyx.password_links where used_at is not null and user_id = $1', [w.cleo])).rows[0].count).toBe('0');
  });
  it('body cap 4 KB, GET refused, wrong content type refused', async () => {
    const b = new Browser(a.base);
    expect((await b.req('POST', '/auth/password', { raw: 'username=ana&password=' + 'x'.repeat(5000) })).status).toBe(413);
    expect((await b.get('/auth/password')).status).toBe(405);
    expect((await b.req('POST', '/auth/password', { raw: '{"username":"ana"}', ct: 'application/json' })).status).toBe(415);
  });
});

describe('too_many slows down, never locks', () => {
  it('after repeated failures the name gets too_many WITHOUT the password being checked; the right password works once the window passes', async () => {
    await setPassword(a, db, 'cleo', PW);
    const go = (password: string) => new Browser(a.base).post('/auth/password', { username: 'cleo', password, return_to: '/team' });
    for (let i = 0; i < 5; i++) expect((await go('wrong wrong wrong ' + i)).location).toBe('/sign-in?e=no_match&return_to=%2Fteam');
    expect((await go('wrong wrong wrong 6')).location).toBe('/sign-in?e=no_match&return_to=%2Fteam'); // the 6th failure starts the window
    const during = await go(PW); // correct, but not confirmed while the window is active
    expect(during.location).toBe('/sign-in?e=too_many&return_to=%2Fteam'); expect(during.headers.getSetCookie()).toEqual([]);
    a.clock.advance(35_000);
    const after = await go(PW);
    expect(after.location).toBe('/team'); expect(after.headers.getSetCookie()[0]).toMatch(/^nyx_dev=/);
  });
  it('unknown names get the same slow-down, and one name does not slow another', async () => {
    const go = (u: string) => new Browser(a.base).post('/auth/password', { username: u, password: 'wrong wrong wrong' });
    for (let i = 0; i < 6; i++) await go('ghostly');
    expect((await go('ghostly')).location).toBe('/sign-in?e=too_many');
    expect((await go('ana')).location).toBe('/sign-in?e=no_match');
  });
  it('the global window is short: at most 30 s, then everyone can try again', async () => {
    a.clock.advance(120_000);
    const go = (u: string, p = 'wrong wrong wrong') => new Browser(a.base).post('/auth/password', { username: u, password: p });
    const seen: string[] = [];
    for (let i = 0; i < 45; i++) seen.push((await go('spray' + i)).location!);
    expect(seen.some((l) => l.includes('too_many'))).toBe(true);
    a.clock.advance(30_000);
    expect((await go('ana', PW)).location).toBe('/');
  });
  it('set-password tries are slowed per link and a dead secret never reveals more than link_dead', async () => {
    a.clock.advance(120_000);
    const go = () => new Browser(a.base).post('/auth/set-password', { secret: 'Z'.repeat(43), password: PW });
    const out: string[] = [];
    for (let i = 0; i < 8; i++) out.push((await go()).location!);
    expect(out[0]).toBe('/choose-password?e=link_dead'); expect(out[7]).toBe('/choose-password?e=too_many');
    const { secret } = await link('ben');
    a.clock.advance(35_000);
    expect((await new Browser(a.base).post('/auth/set-password', { secret, password: PW })).location).toBe('/');
  });
});

describe('policy helpers', () => {
  it('the common list is public data with its licence beside it', async () => {
    expect(passwordProblem('password1234')).toBe('too_common');
    expect(passwordProblem('a very uncommon phrase 9')).toBeNull();
    const fs = await import('node:fs');
    expect(fs.readFileSync(new URL('../data/COMMON-PASSWORDS-LICENSE.txt', import.meta.url), 'utf8')).toMatch(/MIT License/);
    expect(fs.readFileSync(new URL('../data/common-passwords.txt', import.meta.url), 'utf8').split('\n').length).toBeGreaterThan(3000);
    expect(await verifyPassword('x', await hashPassword('x'))).toBe(true);
  });
});
