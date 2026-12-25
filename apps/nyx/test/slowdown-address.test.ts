import { describe, expect, it } from 'vitest'
import { SlowDown } from '../src/limits.ts'
import type { Clock } from '../src/clock.ts';

const fake = () => { let t = 1_000_000; return { now: () => t, advance: (ms: number) => { t += ms; } } as Clock & { advance(ms: number): void }; };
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
  it('guessing one name from many addresses is held to 200 accepted tries an hour (4 IPv4 addresses, and 100 /64s), 1 try a second each, for 2 hours', () => {
    for (const addrs of [Array.from({ length: 4 }, (_, i) => '198.51.100.' + i), Array.from({ length: 100 }, (_, i) => `2001:db8:${i.toString(16)}::1`)]) {
      const c = fake(); const s = new SlowDown(c);
      const perHour = new Array(2).fill(0);
      for (let sec = 0; sec < 2 * 3600; sec++) {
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
    for (let sec = 0; sec < 2 * 3600; sec++) {
      if (s.enter('ana', `2001:db8:0:${fresh.toString(16)}::1`)) { used++; if (used === 5) { fresh++; used = 0; } }
      if (sec % 5 === 0) { tries++; if (s.enter('ana', '203.0.113.7')) s.ok('ana', '203.0.113.7'); else refused++; }
      c.advance(1000);
    }
    expect(tries).toBeGreaterThan(1000);
    expect(refused).toBe(0);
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
});
