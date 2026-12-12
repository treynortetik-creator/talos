import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SlowDown, normAddr } from '../src/limits.ts';
import type { Clock } from '../src/clock.ts';
import { createTestDb, seedWorld, type TestDb } from './helpers.ts';
import { Browser, setPassword, startAuth, type Auth } from './oauth-helpers.ts';

const fake = () => { let t = 1_000_000; return { now: () => t, advance: (ms: number) => { t += ms; } } as Clock & { advance(ms: number): void }; };

const OPTS = { free: 5, nameHourly: 200, hourMs: 3_600_000, perAddress: 40, globalPerWindow: 400, windowMs: 10_000, maxDelayMs: 30_000, maxKeys: 10_000, knownMs: 30 * 86_400_000, knownPerName: 4 };
/** Every attempt is a wrong password: enter() has already counted it. Returns whether it was let in. */
const wrong = (s: SlowDown, name: string, addr: string | null) => s.enter(name, addr);

describe('SlowDown keyed per address and per name', () => {
  it('one address past its window is refused; a second address still gets in', () => {
    const s = new SlowDown(fake());
    let refused = false;
    for (let i = 0; i < 60; i++) if (!s.enter('spray' + i, 'A')) refused = true;
    expect(refused).toBe(true);
    expect(s.enter('someone', 'B')).toBe(true);
  });
  it('failures for a name at address A do not block that name from address B; a success at B clears A too', () => {
    const s = new SlowDown(fake());
    for (let i = 0; i < 6; i++) expect(wrong(s, 'x', 'A')).toBe(true);
    expect(s.enter('x', 'A')).toBe(false);
    expect(s.enter('x', 'B')).toBe(true);
    s.ok('x');
    expect(s.enter('x', 'A')).toBe(true);
  });
  it('the global ceiling still refuses past its (higher) limit, with many addresses', () => {
    const s = new SlowDown(fake());
    let ok = 0;
    for (let i = 0; i < 500; i++) if (s.enter('n' + i, 'addr' + i)) ok++;
    expect(ok).toBe(400);
  });
  it('no address (null) behaves as today: one shared bucket, 40 per 10 s, per-name delay', () => {
    const c = fake(); const s = new SlowDown(c);
    let ok = 0;
    for (let i = 0; i < 60; i++) if (s.enter('n' + i, null)) ok++;
    expect(ok).toBe(40);
    c.advance(10_000);
    for (let i = 0; i < 6; i++) expect(wrong(s, 'x', null)).toBe(true);
    expect(s.enter('x', null)).toBe(false);
    expect(s.enter('x')).toBe(false); // left out is the same as null
  });
  it('all traffic from one address is never refused sooner than the old single 40-per-10-s window', () => {
    const c = fake(); const s = new SlowDown(c);
    for (let i = 0; i < 40; i++) expect(s.enter('user' + i, 'proxy'), 'attempt ' + i).toBe(true);
    expect(s.enter('user40', 'proxy')).toBe(false);
    c.advance(10_000);
    expect(s.enter('user41', 'proxy')).toBe(true);
  });
  it('one address hammering a name for an hour (4 a second) never slows that name from a new address', () => {
    const c = fake(); const s = new SlowDown(c);
    let newAddrRefused = 0, tries = 0;
    for (let t = 0; t < 3600 * 4; t++) {
      s.enter('ana', 'attacker');
      if (t % 20 === 0) { tries++; if (s.enter('ana', 'phone')) s.undo('ana', 'phone'); else newAddrRefused++; } // the real person on a new address, right password
      c.advance(250);
    }
    expect(tries).toBeGreaterThan(500);
    expect(newAddrRefused).toBe(0);
  });
  it('guessing one name from many addresses is held to 200 accepted tries an hour (4 IPv4 addresses, and 100 /64s), 1 try a second each, for 6 hours', () => {
    for (const addrs of [Array.from({ length: 4 }, (_, i) => '198.51.100.' + i), Array.from({ length: 100 }, (_, i) => `2001:db8:${i.toString(16)}::1`)]) {
      const c = fake(); const s = new SlowDown(c);
      const perHour = new Array(6).fill(0);
      for (let sec = 0; sec < 6 * 3600; sec++) {
        for (const a of addrs) if (s.enter('ana', a)) perHour[Math.floor(sec / 3600)]++;
        c.advance(1000);
      }
      for (const n of perHour) expect(n).toBeLessThanOrEqual(200);
      expect(perHour[0]).toBeGreaterThan(100);
    }
  });
  it('cycling to a fresh /64 every 5 accepted tries: a known address still signs in every time', () => {
    const c = fake(); const s = new SlowDown(c);
    s.enter('ana', '203.0.113.7'); s.ok('ana', '203.0.113.7');
    let fresh = 0, used = 0, refused = 0, tries = 0;
    for (let sec = 0; sec < 6 * 3600; sec++) {
      if (s.enter('ana', `2001:db8:0:${fresh.toString(16)}::1`)) { used++; if (used === 5) { fresh++; used = 0; } }
      if (sec % 5 === 0) { tries++; if (s.enter('ana', '203.0.113.7')) s.ok('ana', '203.0.113.7'); else refused++; }
      c.advance(1000);
    }
    expect(tries).toBeGreaterThan(4000);
    expect(refused).toBe(0);
  });
  it('one address alone can never reach the hourly ceiling (its own slot caps it near 125 an hour)', () => {
    const c = fake(); const s = new SlowDown(c);
    let n = 0;
    for (let t = 0; t < 3 * 3600 * 4; t++) { if (s.enter('ana', 'attacker')) n++; c.advance(250); }
    expect(n / 3).toBeLessThan(200);
    expect(s.enter('ana', 'someone-new')).toBe(true);
  });
  it('past the hourly ceiling a new address is refused until the hour rolls; a known address never is; a success clears the count', () => {
    const c = fake(); const s = new SlowDown(c);
    s.enter('ana', '203.0.113.7'); s.ok('ana', '203.0.113.7');
    for (let i = 0; i < 200; i++) s.enter('ana', `2001:db8:${i.toString(16)}::1`);
    expect(s.enter('ana', 'brand-new')).toBe(false);
    expect(s.enter('bob', 'brand-new')).toBe(true);
    expect(s.enter('ana', '203.0.113.7')).toBe(true);
    c.advance(3_600_001);
    expect(s.enter('ana', 'brand-new')).toBe(true);
    for (let i = 0; i < 200; i++) s.enter('ana', `2001:db8:${i.toString(16)}::1`);
    expect(s.enter('ana', 'brand-new')).toBe(false);
    s.ok('ana', '203.0.113.7');
    expect(s.enter('ana', 'brand-new')).toBe(true);
  });
  it('a known address is forgotten after 30 days; the unknown bucket is never a known address', () => {
    const c = fake(); const s = new SlowDown(c);
    s.ok('victim', '198.51.100.5'); s.ok('victim', null);
    c.advance(31 * 86_400_000);
    for (let i = 0; i < 200; i++) s.enter('victim', `2001:db8:${i.toString(16)}::1`);
    expect(s.enter('victim', '198.51.100.5')).toBe(false);
    expect(s.enter('victim', null)).toBe(false);
  });
  it('parallel tries once a delay has ended: only one gets through, per slot and over a name', () => {
    const c = fake(); const s = new SlowDown(c);
    for (let i = 0; i < 6; i++) wrong(s, 'x', 'A');
    c.advance(31_000);
    let passed = 0;
    for (let i = 0; i < 20; i++) if (s.enter('x', 'A')) passed++; // none of them has been answered yet
    expect(passed).toBeLessThanOrEqual(1);
    const n = new SlowDown(c);
    let fresh = 0;
    for (let i = 0; i < 1000; i++) if (n.enter('y', `2001:db8:${i.toString(16)}::1`)) fresh++;
    expect(fresh).toBe(200); // never more than the hourly ceiling, however many arrive at once
  });
  it('undo gives one try back (a try that was not a wrong password)', () => {
    const s = new SlowDown(fake());
    for (let i = 0; i < 5; i++) wrong(s, 'x', 'A');
    s.undo('x', 'A');
    expect(wrong(s, 'x', 'A')).toBe(true);
    expect(s.enter('x', 'A')).toBe(true); // 5 counted, not 6: no delay yet
  });
  it('addresses are normalised: case, an IPv4-mapped prefix, and IPv6 cut to its /64', () => {
    expect(normAddr('2001:DB8:1:2:aaaa:bbbb:cccc:dddd')).toBe(normAddr('2001:db8:1:2::1'));
    expect(normAddr('2001:db8:1:2::1')).not.toBe(normAddr('2001:db8:1:3::1'));
    expect(normAddr('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normAddr('::FFFF:203.0.113.7')).toBe('203.0.113.7');
    expect(normAddr('203.0.113.7')).toBe('203.0.113.7');
    expect(normAddr('unknown')).toBe('unknown');
    const s = new SlowDown(fake());
    let ok = 0;
    for (let i = 0; i < 60; i++) if (s.enter('n' + i, i % 2 ? '2001:db8:1:2::' + i : '2001:db8:1:2:ffff::' + i)) ok++;
    expect(ok).toBe(40); // one /64, one window
  });
  it('a flood of new names never resets a name under attack, nor locks out a new name (a full map drops its lowest count)', () => {
    const c = fake(); const s = new SlowDown(c, { ...OPTS, maxKeys: 50, nameHourly: 20 });
    for (let i = 0; i < 20; i++) expect(s.enter('ana', '198.51.100.' + i)).toBe(true);
    expect(s.enter('ana', '198.51.100.200')).toBe(false); // at the ceiling
    for (let i = 0; i < 300; i++) s.enter('filler' + i, '203.0.113.' + (i % 250));
    expect(s.enter('ana', '198.51.100.201')).toBe(false); // still held: the flood did not evict ana's count
    expect((s as any).hourly.size).toBeLessThanOrEqual(50);
    for (let i = 0; i < 5; i++) expect(s.enter('bob' + i, '192.0.2.' + i), 'a new name after the flood').toBe(true);
    c.advance(OPTS.hourMs); // the hour ends: ana's count may go and ana is let in again
    expect(s.enter('ana', '198.51.100.202')).toBe(true);
  });
  it('the maps stay bounded', () => {
    const c = fake(); const s = new SlowDown(c, { ...OPTS, maxKeys: 50 });
    for (let i = 0; i < 500; i++) { s.enter('n' + i, 'a' + i); s.ok('m' + i, 'a' + i); }
    for (const m of ['keys', 'hourly', 'known'] as const) expect((s as any)[m].size, m).toBeLessThanOrEqual(50);
    expect((s as any).addrs.m.size).toBeLessThanOrEqual(50);
    for (let i = 0; i < 20; i++) s.ok('m499', 'x' + i);
    expect((s as any).known.get('m499').size).toBeLessThanOrEqual(4);
  });
});

describe('POST /auth/password and the upload limiter over HTTP, by edge address', () => {
  let db: TestDb; let a: Auth;
  const KEY = 'edge-key-for-this-test';
  const PW = 'correct horse battery staple';
  beforeAll(async () => { db = await createTestDb(); await seedWorld(db); a = await startAuth(db, { edgeKey: KEY }); await setPassword(a, db, 'ana', PW); });
  afterAll(async () => { await a.close(); await db.drop(); });
  const from = (ip: string, u: string, p: string) => new Browser(a.base).req('POST', '/auth/password', { form: { username: u, password: p }, headers: { 'nyx-edge-key': KEY, 'nyx-client-ip': ip } });
  it('one address flooding past its limit does not stop another address signing in', async () => {
    const seen: string[] = [];
    for (let i = 0; i < 45; i++) seen.push((await from('203.0.113.1', 'spray' + i, 'wrong wrong wrong')).location!);
    expect(seen.some((l) => l.includes('too_many'))).toBe(true);
    expect((await from('203.0.113.2', 'ana', PW)).location).toBe('/');
  });
  it('a flood on /auth/check-link from one address does not block another address', async () => {
    const check = (ip: string, secret: string) => new Browser(a.base).req('POST', '/auth/check-link', { form: { secret }, headers: { 'nyx-edge-key': KEY, 'nyx-client-ip': ip } });
    const codes: number[] = [];
    for (let i = 0; i < 50; i++) codes.push((await check('203.0.113.50', String(i).padStart(43, 'Q'))).status);
    expect(codes).toContain(429);
    expect((await check('203.0.113.51', 'R'.repeat(43))).status).toBe(200);
  });
  it('a client-sent address without the edge key is not believed: it shares the unknown bucket', async () => {
    a.clock.advance(60_000);
    const noKey = (ip: string) => new Browser(a.base).req('POST', '/auth/password', { form: { username: 'ghost', password: 'wrong wrong wrong' }, headers: { 'nyx-client-ip': ip } });
    for (let i = 0; i < 6; i++) await noKey('198.51.100.' + i);
    expect((await noKey('198.51.100.99')).location).toBe('/sign-in?e=too_many');
  });
});
