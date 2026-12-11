import { describe, expect, it } from 'vitest';
import { assertBuiltFor, isOwnOrigin, parsePublicUrl } from '#lib/server/config.ts';
import { readSession } from '#lib/server/session.ts';

describe('the session cookie is read alone', () => {
  const NAME = '__Host-nyx';
  const V = 'abc.DEF_ghi~jkl-123';
  it.each<[string, string | null, string | null]>([
    ['the one cookie', `${NAME}=${V}`, V],
    ['with others beside it, which are never read', `a=1; ${NAME}=${V}; b=2`, V],
    ['with spaces round it', `  ${NAME}=${V}  `, V],
    ['none at all', null, null],
    ['an empty header', '', null],
    ['other cookies only', 'a=1; b=2', null],
    ['a name that only starts the same', `${NAME}x=${V}`, null],
    ['a name that only ends the same', `x${NAME}=${V}`, null],
    ['the same name in another case', `__host-nyx=${V}`, null],
    ['two cookies of the name', `${NAME}=${V}; ${NAME}=other`, null],
    ['two cookies of the name, one empty', `${NAME}=; ${NAME}=${V}`, null],
    ['an empty value', `${NAME}=`, null],
    ['no equals sign', NAME, null],
    ['a value of 512 characters', `${NAME}=${'a'.repeat(512)}`, 'a'.repeat(512)],
    ['a value of 513 characters', `${NAME}=${'a'.repeat(513)}`, null],
    ['percent, equals, plus and slash allowed', `${NAME}=a%2Fb=c+d/e`, 'a%2Fb=c+d/e'],
    ['a space in the value', `${NAME}=a b`, null],
    ['a quote in the value', `${NAME}="abc"`, null],
    ['a comma in the value', `${NAME}=a,b`, null],
    ['a non-ASCII value', `${NAME}=é`, null],
  ])('%s', (_n, header, value) => expect(readSession(header, NAME)).toEqual(value === null ? null : { cookie: value }));
  it('keeps nothing but the value', () => expect(Object.keys(readSession(`a=1; ${NAME}=${V}`, NAME) ?? {})).toEqual(['cookie']));
});

describe('the cookie follows the public address', () => {
  it('is __Host-nyx on https and nyx_dev on loopback http, and the other name is not read', () => {
    expect(parsePublicUrl('https://nyx.example.com').cookieName).toBe('__Host-nyx');
    expect(parsePublicUrl('http://localhost:4173').cookieName).toBe('nyx_dev');
    const https = parsePublicUrl('https://nyx.example.com');
    const http = parsePublicUrl('http://127.0.0.1:44942');
    expect(readSession('nyx_dev=abc', https.cookieName)).toBeNull(); // nyx_dev on https
    expect(readSession('__Host-nyx=abc', http.cookieName)).toBeNull(); // __Host-nyx on http
    expect(readSession('nyx_dev=abc', http.cookieName)).toEqual({ cookie: 'abc' });
    expect(readSession('__Host-nyx=abc', https.cookieName)).toEqual({ cookie: 'abc' });
  });
});

describe('the settings the server refuses to start without', () => {
  it.each(['https://nyx.example.com', 'https://nyx.example.com/', 'https://nyx.example.com:8443', 'http://localhost', 'http://localhost:3000', 'http://127.0.0.1:5173', 'http://[::1]:3000', 'http://app.localhost:3000', 'https://localhost'])('accepts %s', (v) => {
    expect(parsePublicUrl(v).origin).toBe(new URL(v).origin);
  });
  it.each([
    ['nothing', undefined], ['empty', ''], ['no scheme', 'nyx.example.com'], ['http on a real host', 'http://nyx.example.com'], ['http on a lookalike of loopback', 'http://localhost.evil.test'], ['http on 0.0.0.0', 'http://0.0.0.0:3000'],
    ['http on a private address', 'http://192.168.1.5'], ['another scheme', 'ftp://nyx.example.com'], ['a path', 'https://nyx.example.com/app'], ['a query', 'https://nyx.example.com/?a=1'], ['a fragment', 'https://nyx.example.com/#x'],
    ['a sign-in in it', 'https://user:pw@example.com'], ['two slashes at the end', 'https://nyx.example.com//'], ['spaces', ' https://nyx.example.com'], ['not an address', 'https://'],
  ])('refuses %s', (_n, v) => expect(() => parsePublicUrl(v as string | undefined)).toThrow(/NYX_PUBLIC_URL/));
  it('does not repeat what it was given in its message', () => {
    try {
      parsePublicUrl('https://user:secret@example.com');
    } catch (e) {
      expect((e as Error).message).not.toContain('secret');
    }
  });
  it('does not start for another address than the one it was built for', () => {
    expect(() => assertBuiltFor('https://nyx.example.com', 'https://nyx.example.com')).not.toThrow();
    expect(() => assertBuiltFor('https://nyx.example.com', '')).not.toThrow(); // nothing built: the dev server and these tests
    for (const built of ['https://other.example.com', 'http://nyx.example.com', 'https://nyx.example.com:8443', 'https://nyx.example.com/']) expect(() => assertBuiltFor('https://nyx.example.com', built), built).toThrow(/build again/);
  });
});

describe('a write must come from this app\'s own address', () => {
  const OWN = 'https://nyx.example.com';
  it.each<[string, string | null, boolean]>([
    ['the exact origin', OWN, true],
    ['no Origin', null, false],
    ['"null"', 'null', false],
    ['an empty one', '', false],
    ['another host', 'https://evil.example.com', false],
    ['another port', 'https://nyx.example.com:8443', false],
    ['another scheme', 'http://nyx.example.com', false],
    ['a subdomain', 'https://a.nyx.example.com', false],
    ['a longer host', 'https://nyx.example.com.evil.test', false],
    ['a trailing slash', `${OWN}/`, false],
    ['another case', 'https://NYX.example.com', false],
    ['a path', `${OWN}/x`, false],
  ])('%s', (_n, origin, ok) => expect(isOwnOrigin(origin, OWN)).toBe(ok));
});
