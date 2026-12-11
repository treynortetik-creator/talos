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
  it.each([
    ['no session', { session: false }, 401],
    ['not JSON', { type: 'text/plain' }, 415],
    ['no content type', { type: null }, 415],
    ['a body that is not JSON', { body: '{' }, 400],
    ['another field with it', { body: '{"time_zone":"Europe/Paris","brief":{"enabled":true}}' }, 422],
    ['another field instead', { body: '{"brief":{"enabled":true}}' }, 422],
    ['a zone that is not one', { body: '{"time_zone":"Nowhere/Land"}' }, 422],
    ['a zone that is null', { body: '{"time_zone":null}' }, 422],
    ['a list', { body: '["Europe/Paris"]' }, 422],
    ['too much', { body: JSON.stringify({ time_zone: 'x'.repeat(2_000) }) }, 413],
  ])('refuses %s, and the core is not asked', async (_n, init, status) => {
    expect((await call(init)).status).toBe(status);
    expect(sent.calls).toEqual([]);
  });
  it('passes the core\'s refusals on as ours, with no body of its words', async () => {
    const { CoreError } = await import('../../src/lib/server/core.ts');
    for (const [kind, status] of [['signed_out', 401], ['invalid', 422], ['unreachable', 503], ['not_allowed', 403]] as const) {
      sent.fail = new CoreError(kind);
      const r = await call({ origin: 'https://nyx.example.com' });
      expect(r.status, kind).toBe(status);
      expect(await r.text()).toBe('');
    }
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
