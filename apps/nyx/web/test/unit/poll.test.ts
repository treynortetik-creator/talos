import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POLL_MS, POLL_TIMEOUT_MS, startPolling } from '#lib/poll.ts';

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
});
