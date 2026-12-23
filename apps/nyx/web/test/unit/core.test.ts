import { describe, expect, it, vi } from 'vitest';
import { CoreError, createCore } from '../../src/lib/server/core.ts';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const make = (fetchFn: typeof fetch, cookie: string | null = null) =>
  createCore({ baseUrl: 'http://core.test', cookie, fetch: fetchFn, timeoutMs: 50 });
const kindOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(CoreError);
    return (e as CoreError).kind;
  }
  throw new Error('expected a CoreError');
};

describe('core client: DELETE', () => {
  it('sends no body and no content-type, and the browser\'s own Origin', async () => {
    const f = vi.fn<typeof fetch>(async () => json(200, { ok: true }));
    await make(f, 'nyx_dev=abc').send('DELETE', '/api/pages/x?base_version=1', undefined, 'https://nyx.example.com');
    const init = f.mock.calls[0]?.[1];
    expect(init?.method).toBe('DELETE');
    expect(init?.body).toBeUndefined();
    const h = new Headers(init?.headers);
    expect(h.get('content-type')).toBeNull();
    expect(h.get('origin')).toBe('https://nyx.example.com');
  });
});

describe('core client: a POST with no body (restore)', () => {
  it('sends no body and no content-type when the body is null', async () => {
    const f = vi.fn<typeof fetch>(async () => json(200, { ok: true }));
    await make(f, 'nyx_dev=abc').send('POST', '/api/pages/x/restore', null, 'https://nyx.example.com');
    const init = f.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get('content-type')).toBeNull();
  });
});

describe('core client', () => {
  it('sends the session cookie alone, and never an Authorization header', async () => {
    const f = vi.fn<typeof fetch>(async () => json(200, {}));
    await make(f, 'nyx_dev=abc').get('/x');
    await make(f).get('/x');
    const first = new Headers(f.mock.calls[0]?.[1]?.headers);
    expect(first.get('cookie')).toBe('nyx_dev=abc');
    expect(first.get('authorization')).toBeNull();
    expect(new Headers(f.mock.calls[1]?.[1]?.headers).get('cookie')).toBeNull();
  });

  it('a write is JSON, with the browser\'s own Origin passed through unchanged and no other header of the browser', async () => {
    const f = vi.fn<typeof fetch>(async () => json(200, { ok: true }));
    expect(await make(f, 'nyx_dev=abc').send('PUT', '/api/settings', { time_zone: 'Europe/Paris' }, 'https://nyx.example.com')).toEqual({ ok: true });
    const init = f.mock.calls[0]?.[1];
    expect(init?.method).toBe('PUT');
    expect(init?.body).toBe('{"time_zone":"Europe/Paris"}');
    const h = new Headers(init?.headers);
    expect(h.get('origin')).toBe('https://nyx.example.com');
    expect(h.get('content-type')).toBe('application/json');
    expect(h.get('cookie')).toBe('nyx_dev=abc');
    expect([...h.keys()].sort()).toEqual(['accept', 'content-type', 'cookie', 'origin']);
    expect(init?.redirect).toBe('error');
    expect(init?.credentials).toBe('omit');
  });
  it('a 409 and a 422 are their own kinds, with the body kept (not enumerable, so never logged)', async () => {
    for (const [status, kind] of [[409, 'conflict'], [422, 'invalid']] as const) {
      const e = await make(async () => json(status, { error: { code: 'x', secret: 'detail' } })).send('PUT', '/x', {}, 'o').catch((x: unknown) => x);
      expect(e).toBeInstanceOf(CoreError);
      expect((e as CoreError).kind).toBe(kind);
      expect((e as CoreError).body).toEqual({ error: { code: 'x', secret: 'detail' } });
      expect(JSON.stringify(e) + String((e as Error).message)).not.toContain('detail');
    }
  });

  it.each([
    [401, 'signed_out'],
    [403, 'not_allowed'],
    [404, 'not_found'],
    [409, 'conflict'],
    [422, 'invalid'],
    [500, 'failed'],
    [502, 'unreachable'],
    [503, 'unreachable'],
    [504, 'unreachable'],
  ])('a %i answer is %s', async (status, kind) => {
    expect(await kindOf(make(async () => json(status, { error: 'secret detail' })).get('/x'))).toBe(kind);
  });

  it('a refused connection, a slow core and a body that is not JSON are told apart from an answer', async () => {
    expect(await kindOf(make(async () => Promise.reject(new TypeError('refused'))).get('/x'))).toBe('unreachable');
    const hang: typeof fetch = (_u, init) =>
      new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(init.signal?.reason)));
    expect(await kindOf(make(hang).get('/x'))).toBe('unreachable');
    expect(await kindOf(make(async () => new Response('<html>')).get('/x'))).toBe('failed');
  });

  it("never puts the core's own error text, the session or the URL in the error", async () => {
    const p = make(async () => json(500, { error: 'secret detail' }), 'nyx_dev=tok').get('/private/path');
    await expect(p).rejects.toSatisfy(
      (e) => !/secret|tok|private|core\.test/.test(`${(e as Error).message} ${JSON.stringify(e)}`),
    );
  });

  it('follows no redirect and takes only paths on the core', async () => {
    const f = vi.fn<typeof fetch>(async () => json(200, {}));
    await make(f).get('/x');
    expect(f.mock.calls[0]?.[1]?.redirect).toBe('error');
    expect(f.mock.calls[0]?.[1]?.credentials).toBe('omit'); // the browser's cookies are never passed on
    for (const p of ['//evil.test/x', 'http://evil.test/x', 'x', '/\\evil.test'])
      await expect(make(f).get(p)).rejects.toThrow('path');
    expect(f).toHaveBeenCalledTimes(1);
  });
});

import { statusFor } from '../../src/lib/server/core.ts';
describe('our status for what went wrong', () => {
  it('a page that is not there and one you may not see are the same 404', () => {
    expect(statusFor(new CoreError('not_found'))).toBe(404);
    expect(statusFor(new CoreError('not_allowed'))).toBe(404);
  });
  it('a conflict is 409 and an invalid request 422', () => {
    expect(statusFor(new CoreError('conflict'))).toBe(409);
    expect(statusFor(new CoreError('invalid'))).toBe(422);
  });
  it('signed out is 401, an unreachable core 503, anything else 500', () => {
    expect(statusFor(new CoreError('signed_out'))).toBe(401);
    expect(statusFor(new CoreError('unreachable'))).toBe(503);
    expect(statusFor(new CoreError('failed'))).toBe(500);
    expect(statusFor(new Error('x'))).toBe(500);
  });
});

