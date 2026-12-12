import type { Clock } from './clock.ts';

/** A fixed window counter: at most `limit` hits per `windowMs`. */
export class FixedWindow {
  private start = 0; private n = 0;
  private limit: number; private windowMs: number; private clock: Clock;
  constructor(limit: number, windowMs: number, clock: Clock) { this.limit = limit; this.windowMs = windowMs; this.clock = clock; }
  /** True when allowed (and counted). Otherwise the seconds to wait are in `retryAfter`. */
  hit(): { ok: boolean; retryAfter: number } {
    const now = this.clock.now();
    if (now - this.start >= this.windowMs) { this.start = now; this.n = 0; }
    if (this.n >= this.limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((this.start + this.windowMs - now) / 1000)) };
    this.n++;
    return { ok: true, retryAfter: 0 };
  }
  /** Would the next hit be refused? Nothing is counted. */
  full(): { full: boolean; retryAfter: number } {
    const now = this.clock.now();
    if (now - this.start >= this.windowMs || this.n < this.limit) return { full: false, retryAfter: 0 };
    return { full: true, retryAfter: Math.max(1, Math.ceil((this.start + this.windowMs - now) / 1000)) };
  }
}
/** Windows by key (client id, address), bounded in size. */
export class KeyedWindows {
  private m = new Map<string, FixedWindow>();
  private limit: number; private windowMs: number; private clock: Clock; private max: number;
  constructor(limit: number, windowMs: number, clock: Clock, max = 5000) { this.limit = limit; this.windowMs = windowMs; this.clock = clock; this.max = max; }
  hit(key: string) {
    let w = this.m.get(key);
    if (!w) { if (this.m.size >= this.max) this.m.delete(this.m.keys().next().value!); w = new FixedWindow(this.limit, this.windowMs, this.clock); this.m.set(key, w); }
    return w.hit();
  }
  /** Is this key at its limit right now? Nothing is counted. */
  full(key: string) { return this.m.get(key)?.full() ?? { full: false, retryAfter: 0 }; }
}

/**
 * One key per client for the per-address limits: lower case, an IPv4-mapped IPv6 address (::ffff:a.b.c.d) as plain IPv4, and any other
 * IPv6 address cut to its /64 (one household or host owns a whole /64, so it is one client). Anything that is not an address ("unknown")
 * is returned as it is.
 */
export function normAddr(a: string): string {
  const x = a.toLowerCase().split('%')[0];
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(x);
  if (m) return m[1];
  if (!x.includes(':') || !/^[0-9a-f:.]+$/.test(x)) return x;
  const [left, right, ...rest] = x.split('::');
  if (rest.length > 0) return x;
  const l = left ? left.split(':') : [], r = right === undefined ? [] : right ? right.split(':') : [];
  if (right === undefined && l.length !== 8) return x;
  const groups = right === undefined ? l : [...l, ...Array(Math.max(0, 8 - l.length - r.length)).fill('0'), ...r];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return x;
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':') + '::/64';
}

/**
 * Password tries slow down, never lock. What this guarantees, with the numbers:
 *  - One address can never delay a user on another address. Each (name, address) slot has its own growing delay (after 5 free wrong tries,
 *    2, 4, 8 ... capped at 30 s), so one address gets in at most about 125 tries an hour for a name, and nothing it does touches the others.
 *  - Guessing one name from many addresses is held to NAME_HOURLY (200) accepted tries an hour in total, however many addresses (4 or
 *    100 /64s) are used. Every accepted try from an address that is not known for that name counts, whatever its slot's state.
 *  - Delaying a real user on a NEW address needs the 200 to be used up, which takes at least two addresses sustained for the hour (one
 *    slot alone cannot reach it); the user is let in again when the hour rolls, or at once after any success for the name.
 *  - A known address (one that signed in as that name in the last 30 days; a few per name) is never refused by the hourly ceiling and is
 *    held up only by its own slot's delay.
 * Also: at most PER_ADDRESS (40) tries per 10 s per client address (what the one global window was before, so behind one shared proxy
 * address nothing is refused sooner than it used to be) and a global ceiling of 400 per 10 s. No trusted address (null or left out) is
 * the one "unknown" bucket, which behaves as the old single window did and is never remembered as known.
 * Every try is counted as a wrong password the moment it is let in (enter), and given back by ok() or undo() when it was not one, so tries
 * that arrive together cannot all pass a delay that has just ended. While blocked the caller answers too_many WITHOUT checking the
 * password. All maps are bounded by maxKeys. (An earlier name-wide delay, fed by each slot's first tries, was dropped: the hourly ceiling
 * does that job and the delay let guessers past it and could be held on by cycling addresses.)
 */

export class SlowDown {
  private keys = new Map<string, { name: string; fails: number; until: number }>();
  private hourly = new Map<string, { start: number; n: number }>();
  private known = new Map<string, Map<string, number>>();
  private addrs: KeyedWindows;
  private global: FixedWindow;
  private clock: Clock;
  private o: { free: number; nameHourly: number; hourMs: number; perAddress: number; globalPerWindow: number; windowMs: number; maxDelayMs: number; maxKeys: number; knownMs: number; knownPerName: number };
  constructor(clock: Clock, o = { free: 5, nameHourly: 200, hourMs: 3_600_000, perAddress: 40, globalPerWindow: 400, windowMs: 10_000, maxDelayMs: 30_000, maxKeys: 10_000, knownMs: 30 * 86_400_000, knownPerName: 4 }) {
    this.clock = clock; this.o = o;
    this.addrs = new KeyedWindows(o.perAddress, o.windowMs, clock, o.maxKeys);
    this.global = new FixedWindow(o.globalPerWindow, o.windowMs, clock);
  }
  private addr(addr: string | null | undefined) { return addr ? normAddr(addr) : 'unknown'; }
  private slot(name: string, a: string) { return a + '\n' + name; }
  private isKnown(name: string, a: string, now: number) { const t = this.known.get(name)?.get(a); return t !== undefined && now - t < this.o.knownMs; }
  /**
   * The name's count for the current hour (a new one when the hour is over). A full map never lets a flood of new names reset a name
   * that is being guessed: ended hours are swept first, then the entry with the LOWEST count goes. Keeping k counts above a target's
   * costs k tries per filler name, and the global ceiling caps that, so a name under real attack keeps its count. The scan runs only
   * when the map is full, and only for a try that passed the address and global windows.
   */
  private hour(name: string, now: number) {
    let h = this.hourly.get(name);
    if (!h && this.hourly.size >= this.o.maxKeys) {
      for (const [k, v] of this.hourly) if (now - v.start >= this.o.hourMs) this.hourly.delete(k);
      if (this.hourly.size >= this.o.maxKeys) {
        let low: string | undefined, lowN = Infinity;
        for (const [k, v] of this.hourly) if (v.n < lowN) { low = k; lowN = v.n; }
        if (low !== undefined) this.hourly.delete(low);
      }
    }
    if (!h || now - h.start >= this.o.hourMs) { h = { start: now, n: 0 }; this.hourly.set(name, h); }
    return h;
  }
  /** The name's count this hour without creating or sweeping anything. */
  private hourCount(name: string, now: number) { const h = this.hourly.get(name); return h && now - h.start < this.o.hourMs ? h.n : 0; }
  /**
   * Call before any password work. True = go ahead: the try is counted as a wrong password (and in the hourly, address and global windows)
   * until ok() or undo() says otherwise. False = answer too_many; nothing is counted.
   */
  enter(name: string, addr?: string | null): boolean {
    const a = this.addr(addr), now = this.clock.now(), slot = this.slot(name, a);
    const k = this.keys.get(slot);
    if (k && k.until > now) return false;
    if (this.addrs.full(a).full) return false;
    if (this.global.full().full) return false;
    const known = this.isKnown(name, a, now);
    if (!known && this.hourCount(name, now) >= this.o.nameHourly) return false;
    this.addrs.hit(a); this.global.hit();
    if (!known) this.hour(name, now).n++;
    const s = k ?? { name, fails: 0, until: 0 };
    s.fails++;
    if (s.fails > this.o.free) s.until = now + Math.min(2 ** (s.fails - this.o.free) * 1000, this.o.maxDelayMs);
    if (!k && this.keys.size >= this.o.maxKeys) this.keys.delete(this.keys.keys().next().value!);
    this.keys.set(slot, s);
    return true;
  }
  /** Give back the try enter() counted: it was not a wrong password (a form problem, a live link, a server error). */
  undo(name: string, addr?: string | null) {
    const a = this.addr(addr), slot = this.slot(name, a);
    const s = this.keys.get(slot);
    if (!s || s.fails === 0) return;
    s.fails--;
    if (s.fails <= this.o.free) s.until = 0;
    const h = this.hourly.get(name);
    if (h && h.n > 0 && !this.isKnown(name, a, this.clock.now())) h.n--;
  }
  /** A right answer clears the name's counts at every address and remembers this address for the name. */
  ok(name: string, addr?: string | null) {
    for (const [s, k] of this.keys) if (k.name === name) this.keys.delete(s);
    this.hourly.delete(name);
    if (!addr) return;
    const a = this.addr(addr);
    const m = this.known.get(name) ?? new Map<string, number>();
    m.delete(a); m.set(a, this.clock.now());
    while (m.size > this.o.knownPerName) m.delete(m.keys().next().value!);
    this.known.delete(name); // re-insert: the map's order is oldest-first
    if (this.known.size >= this.o.maxKeys) this.known.delete(this.known.keys().next().value!);
    this.known.set(name, m);
  }
}
