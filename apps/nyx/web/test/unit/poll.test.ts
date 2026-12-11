import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLL_MAX_MS, POLL_MS, POLL_TIMEOUT_MS, startPolling } from '#lib/poll.ts';

type Reply = { status: number; ok: boolean; json: () => Promise<unknown> };
const ok = (status: unknown): Reply => ({ status: 200, ok: true, json: async () => ({ status }) });
const code = (status: number): Reply => ({ status, ok: false, json: async () => ({ message: 'x' }) });

const signals: AbortSignal[] = [];
const setup = (replies: (Reply | Error | Promise<Reply>)[], visible = true) => {
  let seen = visible;
  let wake: (() => void) | undefined;
  const calls: number[] = [];
  const statuses: unknown[] = [];
  const problems: (string | null)[] = [];
  let signedOut = 0;
  let notFound = 0;
  const queue = [...replies];
  const stop = startPolling({
    load: async (signal: AbortSignal) => {
      signals.push(signal);
      calls.push(Date.now());
      const r = queue.shift() ?? ok('same');
      if (r instanceof Error) throw r;
      return r;
    },
    onStatus: (s) => statuses.push(s),
    onProblem: (p) => problems.push(p),
    onSignedOut: () => signedOut++,
    onNotFound: () => notFound++,
    visible: () => seen,
    onVisible: (cb) => {
      wake = cb;
      return () => (wake = undefined);
    },
  });
  return {
    calls, statuses, problems, stop,
    signedOut: () => signedOut,
    notFound: () => notFound,
    show: () => ((seen = true), wake?.()),
    hide: () => (seen = false),
    listening: () => wake !== undefined,
  };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('a core that has no set-up answer yet (404)', () => {
  it('stops for good at the first 404: said once, no problem, no backoff, no more asks, and the tab shown again does not ask', async () => {
    const p = setup([code(404), ok(1)]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(p.calls).toHaveLength(1);
    expect(p.notFound()).toBe(1);
    expect(p.problems).toEqual([]);
    expect(p.signedOut()).toBe(0);
    await vi.advanceTimersByTimeAsync(200_000);
    p.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(1);
    expect(p.listening()).toBe(false);
    expect(p.statuses).toEqual([]);
  });
});

describe('backing off while the core is down or wrong', () => {
  it('waits 3, 6, 12, 24, 48, then 60 seconds between asks while it keeps failing, and goes back to 3 after one good answer', async () => {
    expect(POLL_MAX_MS).toBe(60_000);
    const p = setup([code(500), code(503), new Error('net'), ok(0), ok(0), ok(0), code(500), ok(1)].concat(Array.from({ length: 4 }, () => code(500))));
    const gaps: number[] = [];
    let last = 0;
    for (let t = 1_000; t <= 700_000 && p.calls.length < 14; t += 1_000) {
      const before = p.calls.length;
      await vi.advanceTimersByTimeAsync(1_000);
      if (p.calls.length > before) {
        gaps.push(t - last);
        last = t;
      }
    }
    // (after the first 3 s start) three failures: 6, 12 after them; the good ones are 3 s apart again; a failure then 3 then 6
    expect(gaps.slice(0, 8)).toEqual([3_000, 3_000, 6_000, 12_000, 3_000, 3_000, 3_000, 3_000]);
    p.stop();
  });
  it('keeps 60 seconds as the longest wait, and the tab shown again still asks at once', async () => {
    const p = setup(Array.from({ length: 12 }, () => code(500)));
    await vi.advanceTimersByTimeAsync(3_000 + 3_000 + 6_000 + 12_000 + 24_000 + 48_000 + 60_000);
    expect(p.calls).toHaveLength(7);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(p.calls).toHaveLength(7);
    p.hide();
    p.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(8);
    p.stop();
  });
});

describe('polling the set-up answer', () => {
  it('asks about every 3 seconds: first 3 seconds after the start, then 3 seconds after each answer', async () => {
    expect(POLL_MS).toBe(3000);
    const p = setup([ok(1), ok(2)]);
    await vi.advanceTimersByTimeAsync(2999);
    expect(p.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2999);
    expect(p.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.calls).toHaveLength(2);
    expect(p.statuses).toEqual([1, 2]);
    p.stop();
  });

  it('never asks while the last ask has not been answered', async () => {
    const slow = new Promise<Reply>(() => {});
    const p = setup([slow]);
    await vi.advanceTimersByTimeAsync(3000 + POLL_TIMEOUT_MS - 1); // (until it is given up)
    expect(p.calls).toHaveLength(1);
    p.stop();
  });

  it('does not ask while the tab is hidden, and asks at once when it is shown again', async () => {
    const p = setup([ok(1)], false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(p.calls).toHaveLength(0);
    p.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(1);
    expect(p.statuses).toEqual([1]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(p.calls).toHaveLength(2);
    p.stop();
  });

  it('a tab hidden after some asks stops asking, and picks up when shown', async () => {
    const p = setup([ok(1)]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(p.calls).toHaveLength(1);
    p.hide();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(p.calls).toHaveLength(1);
    p.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(2);
    p.stop();
  });

  it.each([401, 403])('stops for good on %i and says the person is signed out, once', async (status) => {
    const p = setup([ok(1), code(status)]);
    await vi.advanceTimersByTimeAsync(6000);
    expect(p.signedOut()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.calls).toHaveLength(2);
    expect(p.signedOut()).toBe(1);
    expect(p.problems).toEqual([]); // (nothing was wrong, so nothing is cleared)
    expect(p.listening()).toBe(false);
  });

  it('a core that cannot be reached, or fails, is said, and the asking goes on; a good answer clears it', async () => {
    const p = setup([code(503), code(500), new TypeError('Failed to fetch'), ok(4)]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(p.problems).toEqual(['unreachable']);
    await vi.advanceTimersByTimeAsync(3000);
    expect(p.problems).toEqual(['unreachable', 'failed']);
    await vi.advanceTimersByTimeAsync(6000); // (it backs off: 3, 6, 12 ...)
    expect(p.problems).toEqual(['unreachable', 'failed', 'unreachable']);
    await vi.advanceTimersByTimeAsync(12000);
    expect(p.problems).toEqual(['unreachable', 'failed', 'unreachable', null]);
    expect(p.statuses).toEqual([4]);
    p.stop();
  });

  it('an answer that is not a status is a failure, never a crash', async () => {
    const p = setup([{ status: 200, ok: true, json: async () => ({ nope: 1 }) }, { status: 200, ok: true, json: () => Promise.reject(new SyntaxError('bad')) }, ok(5)]);
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(6000);
    expect(p.problems).toEqual(['failed', null]); // (said when it changes, not on every ask)
    expect(p.statuses).toEqual([5]);
    p.stop();
  });

  it('a tab shown while an ask is still on its way does not ask again', async () => {
    const slow = new Promise<Reply>(() => {});
    const p = setup([slow]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(p.calls).toHaveLength(1);
    p.show();
    p.show();
    await vi.advanceTimersByTimeAsync(0);
    expect(p.calls).toHaveLength(1);
    p.stop();
  });

  it('an ask that is never answered is given up after the timeout: said as unreachable, cut off, and the asking goes on', async () => {
    signals.length = 0;
    expect(POLL_TIMEOUT_MS).toBe(10_000);
    const p = setup([new Promise<Reply>(() => {}), ok(9)]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(p.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(POLL_TIMEOUT_MS - 1);
    expect(p.problems).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.problems).toEqual(['unreachable']);
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(p.calls).toHaveLength(2);
    expect(p.statuses).toEqual([9]);
    expect(p.problems).toEqual(['unreachable', null]);
    p.stop();
  });

  it('stop ends it: no more asks, nothing said of an answer still on its way, nothing listening', async () => {
    let release: (r: Reply) => void = () => {};
    const p = setup([new Promise<Reply>((r) => (release = r))]);
    await vi.advanceTimersByTimeAsync(3000);
    p.stop();
    release(code(401));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.calls).toHaveLength(1);
    expect(p.signedOut()).toBe(0);
    expect(p.statuses).toEqual([]);
    expect(p.listening()).toBe(false);
  });
});
