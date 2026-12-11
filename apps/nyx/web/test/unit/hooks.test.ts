import { describe, expect, it, vi } from 'vitest';

vi.mock('$app/env', () => ({ building: false }));
vi.mock('$app/env/private', () => ({ NYX_PUBLIC_URL: 'https://nyx.example.com' }));

const OWN = 'https://nyx.example.com';
const run = async (method: string, headers: Record<string, string> = {}, path = '/team') => {
  const { handle } = await import('../../src/hooks.server.ts');
  const resolve = vi.fn(async () => new Response('page', { headers: { 'cache-control': 'public, max-age=60' } }));
  const event = { request: new Request(`${OWN}${path}`, { method, headers }), url: new URL(`${OWN}${path}`), isDataRequest: false, locals: {} as { session?: unknown } };
  const res = await (handle as unknown as (a: unknown) => Promise<Response>)({ event, resolve });
  return { res, resolve, event };
};

describe('the hook that stands before every route', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('%s with no Origin, "null" or another origin is 403 plain text, and no route runs', async (method) => {
    for (const origin of [undefined, 'null', 'https://evil.example.com', 'http://nyx.example.com', 'https://nyx.example.com:8443', `${OWN}/`]) {
      const { res, resolve } = await run(method, origin === undefined ? {} : { origin });
      expect(res.status, `${method} ${origin}`).toBe(403);
      expect(res.headers.get('content-type')).toContain('text/plain');
      expect(await res.text()).toBe('Forbidden');
      expect(resolve).not.toHaveBeenCalled();
    }
  });
  it('a write from its own origin goes on to the route', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const { res, resolve } = await run(method, { origin: OWN });
      expect(res.status, method).toBe(200);
      expect(resolve).toHaveBeenCalledTimes(1);
    }
  });
  it('a GET or HEAD needs no Origin', async () => {
    for (const method of ['GET', 'HEAD']) expect((await run(method)).res.status, method).toBe(200);
  });
  it('every answer: same-origin referrer (never no-referrer), no sniffing, no framing, nothing cached', async () => {
    for (const r of [await run('GET'), await run('POST')]) {
      expect(r.res.headers.get('referrer-policy')).toBe('same-origin');
      expect(r.res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.res.headers.get('x-frame-options')).toBe('DENY');
      expect(r.res.headers.get('cache-control')).toBe('private, no-store');
    }
  });
  it('reads the session from the one cookie of its name, here __Host-nyx (https); nyx_dev is not one', async () => {
    expect((await run('GET', { cookie: 'a=1; __Host-nyx=abc123' })).event.locals.session).toEqual({ cookie: 'abc123' });
    expect((await run('GET', { cookie: 'nyx_dev=abc123' })).event.locals.session).toBeNull();
    expect((await run('GET', { cookie: '__Host-nyx=a; __Host-nyx=b' })).event.locals.session).toBeNull();
    expect((await run('GET')).event.locals.session).toBeNull();
  });
  it('an address with a file extension that is not a real file is a plain 404, and no route runs', async () => {
    const { res, resolve } = await run('GET', {}, '/x.png');
    expect(res.status).toBe(404);
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('every route can be sent 210 MB (BODY_SIZE_LIMIT), so the hook keeps what the edge keeps: 1 MB, except POST /import/upload', () => {
  const big = String(1024 * 1024 + 1);
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s over 1 MB is 413 and no route runs', async (method) => {
    const { res, resolve } = await run(method, { origin: OWN, 'content-length': big });
    expect(res.status).toBe(413);
    expect(resolve).not.toHaveBeenCalled();
  });
  it('a body with no length (chunked) is 413 too', async () => {
    const { res, resolve } = await run('POST', { origin: OWN, 'transfer-encoding': 'chunked' });
    expect(res.status).toBe(413);
    expect(resolve).not.toHaveBeenCalled();
  });
  it('1 MB exactly, a small body, and no body at all go on', async () => {
    for (const h of [{ 'content-length': String(1024 * 1024) }, { 'content-length': '12' }, {}] as Record<string, string>[]) expect((await run('POST', { origin: OWN, ...h })).res.status).toBe(200);
  });
  it('exactly POST /import/upload takes any size; a look-alike does not', async () => {
    expect((await run('POST', { origin: OWN, 'content-length': String(200 * 1024 * 1024) }, '/import/upload')).res.status).toBe(200);
    expect((await run('POST', { origin: OWN, 'transfer-encoding': 'chunked' }, '/import/upload')).res.status).toBe(200);
    for (const p of ['/import/upload/', '/import/upload/x', '/import/Upload', '/import']) expect((await run('POST', { origin: OWN, 'content-length': big }, p)).res.status, p).toBe(413);
  });
  it('a GET is not asked about its length', async () => {
    expect((await run('GET', { 'content-length': big })).res.status).toBe(200);
  });
});

describe('the address the build is for', () => {
  const load = async (built: string) => {
    vi.resetModules();
    vi.stubGlobal('__NYX_BUILT_ORIGIN__', built);
    try {
      return await import('../../src/hooks.server.ts');
    } finally {
      vi.unstubAllGlobals();
    }
  };
  it('starts for the address it was built for, and refuses to start for another', async () => {
    await expect(load('https://nyx.example.com')).resolves.toBeTruthy();
    await expect(load('')).resolves.toBeTruthy();
    await expect(load('https://other.example.com')).rejects.toThrow(/build again/);
  });
});
