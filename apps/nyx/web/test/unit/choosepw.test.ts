import { describe, expect, it } from 'vitest';
import { checkLink, parseFragment, readKept, takeLink } from '#lib/choosepw.ts'

const S = 'abcDEF0123456789_-xyz';
const mem = (): Storage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), clear: () => data.clear(), key: () => null, length: 0 };
};

describe('the link fragment', () => {
  it('reads the secret and the username', () => expect(parseFragment(`#s=${S}&u=ana`)).toEqual({ s: S, u: 'ana' }));
  it.each([
    ['no fragment', ''], ['no hash sign', `s=${S}&u=ana`], ['no secret', '#u=ana'], ['no username', `#s=${S}`], ['a secret of 15', `#s=${'a'.repeat(15)}&u=ana`], ['a secret of 201', `#s=${'a'.repeat(201)}&u=ana`],
    ['a bad character in the secret', `#s=${'a'.repeat(15)}!&u=ana`], ['an empty username', `#s=${S}&u=`], ['a username of 65', `#s=${S}&u=${'a'.repeat(65)}`], ['a control character in the username', `#s=${S}&u=a%00b`],
  ])('has no link with %s', (_n, hash) => expect(parseFragment(hash)).toBeNull());
});

describe('taking the link out of the address bar', () => {
  const win = (hash: string) => {
    const calls: unknown[][] = [];
    return { calls, location: { hash, pathname: '/choose-password', search: '' }, history: { state: { n: 1 }, replaceState: (...a: unknown[]) => void calls.push(a) } };
  };
  it('removes the fragment from the address, keeps the link for this tab, and gives it back', () => {
    const w = win(`#s=${S}&u=ana`);
    const s = mem();
    expect(takeLink(w, s)).toEqual({ s: S, u: 'ana' });
    expect(w.calls).toEqual([[{ n: 1 }, '', '/choose-password']]);
    expect(readKept(s)).toEqual({ s: S, u: 'ana' });
  });
});

describe('asking the core whether a link is still good', () => {
  const answer = (status: number, body: unknown): typeof fetch => (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as typeof fetch;
  it('alive and dead are the core\'s words; the secret goes in the form body only, never the address', async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const send = (async (url: string, init: RequestInit) => (seen.push({ url, init }), new Response('{"link":"alive"}', { status: 200 }))) as unknown as typeof fetch;
    expect(await checkLink(S, send)).toBe('alive');
    expect(seen[0]!.url).toBe('/auth/check-link');
    expect(seen[0]!.url).not.toContain(S);
    expect(String(seen[0]!.init.body)).toBe(`secret=${S}`);
    expect((seen[0]!.init.headers as Record<string, string>)['content-type']).toBe('application/x-www-form-urlencoded');
    expect(await checkLink(S, answer(200, { link: 'dead' }))).toBe('dead');
  });
});
