import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendZoneOnce } from '#lib/zone.ts';

const sent = vi.hoisted(() => ({ calls: [] as unknown[][], fail: null as unknown }));
vi.mock('../../src/lib/server/load.ts', () => ({
  coreFor: () => ({ send: async (...a: unknown[]) => { sent.calls.push(a); if (sent.fail) throw sent.fail; return {}; } }),
}));
vi.mock('../../src/lib/server/core.ts', () => ({
  CoreError: class extends Error { constructor(readonly kind: string) { super(kind); } },
  statusFor: (e: { kind?: string }) => (e.kind === 'signed_out' ? 401 : e.kind === 'invalid' ? 422 : e.kind === 'not_allowed' ? 404 : 503),
}));

const call = async (init: { body?: string; type?: string | null; origin?: string | null; session?: boolean }) => {
  const { POST } = await import('../../src/routes/zone/+server.ts');
  const headers = new Headers();
  if (init.type !== null) headers.set('content-type', init.type ?? 'application/json');
  if (init.origin) headers.set('origin', init.origin);
  const request = new Request('http://nyx.test/zone', { method: 'POST', headers, body: init.body ?? '{"time_zone":"Europe/Paris"}' });
  return (POST as unknown as (e: unknown) => Promise<Response>)({ request, locals: { session: init.session === false ? null : { cookie: 'c' } } });
};

describe('POST /zone: the browser\'s own zone, to the core, as the person', () => {
  beforeEach(() => { sent.calls = []; sent.fail = null; });
  it('puts the zone, and only the zone, with the browser\'s own Origin passed through', async () => {
    expect((await call({ origin: 'https://nyx.example.com' })).status).toBe(204);
    expect(sent.calls).toEqual([['PUT', '/api/settings', { time_zone: 'Europe/Paris' }, 'https://nyx.example.com']]);
  });
});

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
