import { describe, expect, it, vi } from 'vitest'
import { sendZoneOnce } from '#lib/zone.ts';

const sent = vi.hoisted(() => ({ calls: [] as unknown[][], fail: null as unknown }));
vi.mock('../../src/lib/server/load.ts', () => ({
  coreFor: () => ({ send: async (...a: unknown[]) => { sent.calls.push(a); if (sent.fail) throw sent.fail; return {}; } }),
}));
vi.mock('../../src/lib/server/core.ts', () => ({
  CoreError: class extends Error { constructor(readonly kind: string) { super(kind); } },
  statusFor: (e: { kind?: string }) => (e.kind === 'signed_out' ? 401 : e.kind === 'invalid' ? 422 : e.kind === 'not_allowed' ? 404 : 503),
}));

describe('the browser side: once per load, and silent', () => {
  it('sends its zone once, then asks the page to load again; never again in this tab, failure or not', async () => {
    const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
    const then = vi.fn();
    await sendZoneOnce(true, then, fetchFn); // already set: nothing
    expect(fetchFn).not.toHaveBeenCalled();
    await sendZoneOnce(false, then, fetchFn);
    await sendZoneOnce(false, then, fetchFn);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe('/zone');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    expect(then).toHaveBeenCalledTimes(1);
  });
});
