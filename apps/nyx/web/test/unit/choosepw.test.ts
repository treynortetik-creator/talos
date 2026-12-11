import { describe, expect, it } from 'vitest';
import { checkLink, checkPasswords, forget, keep, parseFragment, readKept, takeLink } from '#lib/choosepw.ts';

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
  it('takes a secret of 16 and of 200, and a username of 1 and of 64', () => {
    expect(parseFragment(`#s=${'a'.repeat(16)}&u=a`)).not.toBeNull();
    expect(parseFragment(`#s=${'a'.repeat(200)}&u=${'a'.repeat(64)}`)).not.toBeNull();
  });
  it('shows a username as it is, whatever it holds (it is text, never markup)', () => expect(parseFragment(`#s=${S}&u=%3Cb%3Eana%3C%2Fb%3E`)?.u).toBe('<b>ana</b>'));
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
  it('removes any fragment, even one that is no link', () => {
    const w = win('#nonsense');
    expect(takeLink(w, mem())).toBeNull();
    expect(w.calls).toHaveLength(1);
  });
  it('on a reload reads what was kept, and touches no address', () => {
    const s = mem();
    keep({ s: S, u: 'ana' }, s);
    const w = win('');
    expect(takeLink(w, s)).toEqual({ s: S, u: 'ana' });
    expect(w.calls).toEqual([]);
  });
  it('forgets on request, and a kept value that is not a link is not one', () => {
    const s = mem();
    keep({ s: S, u: 'ana' }, s);
    forget(s);
    expect(readKept(s)).toBeNull();
    s.setItem('nyx-choose-password', '{"s":"short","u":"x"}');
    expect(readKept(s)).toBeNull();
    s.setItem('nyx-choose-password', 'not json');
    expect(readKept(s)).toBeNull();
  });
  it('with storage that throws, the link is still given for this load, and nothing breaks', () => {
    const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    expect(takeLink(win(`#s=${S}&u=ana`), broken)).toEqual({ s: S, u: 'ana' });
    expect(readKept(broken)).toBeNull();
    expect(() => forget(broken)).not.toThrow();
  });
});

describe('the checks before posting, on code points after NFC', () => {
  const pw = (n: number) => 'a'.repeat(n);
  it.each([[11, 'too_short'], [12, null], [256, null], [257, 'too_long']] as const)('%i characters: %s', (n, want) => expect(checkPasswords(pw(n), pw(n))).toBe(want));
  it('counts an emoji as one', () => {
    expect(checkPasswords('😀'.repeat(12), '😀'.repeat(12))).toBeNull(); // 12 points, 24 UTF-16 units
    expect(checkPasswords('😀'.repeat(11), '😀'.repeat(11))).toBe('too_short');
    expect(checkPasswords('😀'.repeat(256), '😀'.repeat(256))).toBeNull();
    expect(checkPasswords('😀'.repeat(257), '😀'.repeat(257))).toBe('too_long');
  });
  it('counts after NFC: a letter and its combining mark are one point', () => {
    const decomposed = 'é'.repeat(12); // 24 code points, 12 after NFC
    expect(checkPasswords(decomposed, decomposed)).toBeNull();
    expect(checkPasswords('é'.repeat(11), 'é'.repeat(11))).toBe('too_short');
    expect(checkPasswords('é'.repeat(256), 'é'.repeat(256))).toBeNull();
    expect(checkPasswords('é'.repeat(257), 'é'.repeat(257))).toBe('too_long');
  });
  it('wants the two to match, composed or not', () => {
    expect(checkPasswords(pw(12), pw(13))).toBe('mismatch');
    expect(checkPasswords('é'.repeat(12), 'é'.repeat(12))).toBeNull();
    expect(checkPasswords(pw(12), pw(12).toUpperCase())).toBe('mismatch');
  });
  it('says too short before it says they differ', () => expect(checkPasswords(pw(5), pw(6))).toBe('too_short'));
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
  it('429 is too many tries (the link may be alive); every other answer is unknown, never dead', async () => {
    expect(await checkLink(S, answer(429, { error: 'too_many' }))).toBe('too_many');
    for (const status of [403, 405, 413, 415, 500, 502]) expect(await checkLink(S, answer(status, { link: 'dead' })), String(status)).toBe('unknown');
    expect(await checkLink(S, answer(200, { link: 'maybe' }))).toBe('unknown');
    expect(await checkLink(S, answer(200, 'not json'))).toBe('unknown');
    expect(await checkLink(S, (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBe('unknown');
  });
});
