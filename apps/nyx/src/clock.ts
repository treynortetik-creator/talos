/** The one clock for everything the process times itself (token expiry, rate-limit windows, signed cookies). Tests set it. */
export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };
export class FakeClock implements Clock {
  private t: number;
  constructor(t = Date.now()) { this.t = t; }
  now() { return this.t; }
  /** Long jumps: set an absolute time. */
  set(ms: number) { this.t = ms; }
  /** Short moves only. */
  advance(ms: number) { this.t += ms; }
}
