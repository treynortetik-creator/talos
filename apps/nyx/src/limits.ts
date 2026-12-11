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
 * Password tries slow down, never lock. Per name (the submitted, normalised name, whether or not it exists): after FREE failures in a row
 * each further failure blocks that name for a growing delay (2, 4, 8 ... capped at 30 s). Globally: at most GLOBAL attempts per 10 s window,
 * so the longest anyone can be held is the rest of one window. While blocked the caller answers too_many WITHOUT checking the password.
 */
export class SlowDown {
  private keys = new Map<string, { fails: number; until: number }>();
  private gStart = 0; private gN = 0;
  private clock: Clock; private o: { free: number; globalPerWindow: number; windowMs: number; maxDelayMs: number; maxKeys: number };
  constructor(clock: Clock, o = { free: 5, globalPerWindow: 40, windowMs: 10_000, maxDelayMs: 30_000, maxKeys: 10_000 }) { this.clock = clock; this.o = o; }
  /** Call before any password work. True = go ahead (the global attempt is counted); false = answer too_many. */
  enter(key: string): boolean {
    const now = this.clock.now();
    if (now - this.gStart >= this.o.windowMs) { this.gStart = now; this.gN = 0; }
    const k = this.keys.get(key);
    if (k && k.until > now) return false;
    if (this.gN >= this.o.globalPerWindow) return false;
    this.gN++;
    return true;
  }
  fail(key: string) {
    const now = this.clock.now();
    const k = this.keys.get(key) ?? { fails: 0, until: 0 };
    k.fails++;
    if (k.fails > this.o.free) k.until = now + Math.min(2 ** (k.fails - this.o.free) * 1000, this.o.maxDelayMs);
    if (!this.keys.has(key) && this.keys.size >= this.o.maxKeys) this.keys.delete(this.keys.keys().next().value!);
    this.keys.set(key, k);
  }
  ok(key: string) { this.keys.delete(key); }
}
