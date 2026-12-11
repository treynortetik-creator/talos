import { describe, expect, it, vi } from 'vitest';
import { signOut } from '#lib/signout.ts';

const store = () => {
  const m = new Map<string, string>([['draft', 'x']]);
  return { m, s: { clear: () => m.clear() } as unknown as Storage };
};
const run = async (res: () => Promise<Response>) => {
  const a = store();
  const b = store();
  const load = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(res);
  await signOut({ fetch, sessionStorage: a.s, localStorage: b.s, load });
  return { a, b, load, fetch };
};

describe('signing out', () => {
  it('posts to /auth/sign-out, drops what this device kept when told to, and then loads /sign-in whole', async () => {
    const r = await run(async () => new Response(JSON.stringify({ signed_out: true, drop_local_data: true }), { status: 200 }));
    expect(r.fetch.mock.calls[0]?.[0]).toBe('/auth/sign-out');
    expect(r.fetch.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(r.a.m.size + r.b.m.size).toBe(0);
    expect(r.load).toHaveBeenCalledWith('/sign-in');
  });
  it('keeps what it is not told to drop, but still leaves', async () => {
    const r = await run(async () => new Response(JSON.stringify({ signed_out: true, drop_local_data: false }), { status: 200 }));
    expect(r.a.m.size).toBe(1);
    expect(r.load).toHaveBeenCalledWith('/sign-in');
  });
  it('leaves when the network is gone, or the answer is not JSON, and clears nothing it was not told to', async () => {
    const down = await run(async () => Promise.reject(new TypeError('Failed to fetch')));
    expect(down.a.m.size).toBe(1);
    expect(down.load).toHaveBeenCalledWith('/sign-in');
    const odd = await run(async () => new Response('<html>', { status: 200 }));
    expect(odd.a.m.size).toBe(1);
    expect(odd.load).toHaveBeenCalledWith('/sign-in');
    const refused = await run(async () => new Response('Forbidden', { status: 403 }));
    expect(refused.a.m.size).toBe(1);
  });
  it('storage that is blocked does not stop it leaving', async () => {
    const load = vi.fn();
    const blocked = { clear: () => { throw new Error('blocked'); } } as unknown as Storage;
    await signOut({ fetch: async () => new Response('{"drop_local_data":true}'), sessionStorage: blocked, localStorage: blocked, load });
    expect(load).toHaveBeenCalledWith('/sign-in');
  });
});

describe('signing out and the drafts', () => {
  const kept = () => {
    const m = new Map<string, string>([['nyx-draft:abc:p1', '{}'], ['theme', 'x']]);
    const s = { get length() { return m.size; }, key: (i: number) => [...m.keys()][i] ?? null, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), clear: () => m.clear() } as Storage;
    return { m, s };
  };
  const go = async (res: () => Promise<Response>) => {
    const local = kept();
    await signOut({ fetch: vi.fn<typeof globalThis.fetch>(res), sessionStorage: store().s, localStorage: local.s, load: vi.fn() });
    return local.m;
  };
  it('every draft is gone when the core says to drop local data (with the rest)', async () => {
    expect((await go(async () => new Response('{"drop_local_data":true}'))).size).toBe(0);
  });
  it('every draft is gone even when the core did not say so, and the rest of the storage stays', async () => {
    expect([...(await go(async () => new Response('{"drop_local_data":false}'))).keys()]).toEqual(['theme']);
  });
  it('every draft is gone when the network is gone, or the answer is odd', async () => {
    expect([...(await go(async () => Promise.reject(new TypeError('x')))).keys()]).toEqual(['theme']);
    expect([...(await go(async () => new Response('<html>'))).keys()]).toEqual(['theme']);
  });
});
