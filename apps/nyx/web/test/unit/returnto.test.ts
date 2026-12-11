import { describe, expect, it } from 'vitest';
import { signInHref, validReturnTo } from '#lib/returnto.ts';

const U = '5e0d3a72-91c4-4c1b-8d25-6a7f0b9e3c14';
const TOKEN = 'a'.repeat(20);

// The web side of the rule the core also checks. Allowed values come back as they went in.
const ALLOWED = [
  '/', '/team', '/company', '/search', '/explore', '/explore/graph', '/reviews', '/settings', '/setup', '/setup/connect', '/setup/a-1', `/setup/${'a'.repeat(40)}`,
  `/page/${U}`, `/page/${U}/edit`, `/page/${U}/history-2`, `/reviews/${U}`, `/suggestion/${U}`, '/team/new', '/company/new', '/import', `/import/${U}`,
  `/oauth/consent?req=${TOKEN}`, `/oauth/consent?req=${'A_-9'.repeat(16)}`, `/oauth/consent?req=${'b'.repeat(64)}`,
  '/%74eam', // an encoded letter decodes to a path on the list
];
const REFUSED: [string, string][] = [
  ['double slash at the start', '//evil.test'], ['double slash inside', '/team//x'], ['backslash', '/team\\x'], ['encoded backslash lower', '/team%5cx'], ['encoded backslash upper', '/team%5Cx'],
  ['encoded slash lower', '/page%2f' + U], ['encoded slash upper', '/page%2F' + U], ['encoded dot lower', '/%2e%2e/team'], ['encoded dot upper', '/%2E/team'], ['a dot segment', '/team/../company'],
  ['a newline', '/team\n'], ['an encoded newline', '/team%0a'], ['a tab', '/team\t'], ['a NUL', '/team\u0000'], ['DEL', '/team\u007f'], ['an encoded NUL', '/team%00'],
  ['an absolute address', 'https://evil.test/'], ['a scheme', 'javascript:alert(1)'], ['no leading slash', 'team'], ['empty', ''], ['a space', '/team '],
  ['a query on a path', '/search?q=x'], ['a query on /', '/?a=b'], ['a fragment', '/team#x'], ['a trailing slash', '/team/'],
  ['an unknown path', '/admin'], ['a longer unknown path', '/settings/extra/more'], ['an uppercase uuid', `/page/${U.toUpperCase()}`], ['a short uuid', '/page/5e0d3a72'], ['a uuid with a bad character', `/page/${U.replace('5', 'g')}`],
  ['a word with a capital', `/page/${U}/Edit`], ['a word of 41 letters', `/page/${U}/${'a'.repeat(41)}`], ['a word with an underscore', '/setup/a_b'], ['an empty word', '/setup/'],
  ['consent with a token too short', `/oauth/consent?req=${'a'.repeat(19)}`], ['consent with a token too long', `/oauth/consent?req=${'a'.repeat(65)}`], ['consent with a bad character', `/oauth/consent?req=${'a'.repeat(19)}!`],
  ['consent with a second query', `/oauth/consent?req=${TOKEN}&x=1`], ['consent with no query', '/oauth/consent'], ['consent with another key', `/oauth/consent?id=${TOKEN}`], ['an encoded question mark', `/oauth/consent%3Freq=${TOKEN}`],
  ['a path of a different case', '/Team'], ['longer than 400 characters', `/${'x'.repeat(401)}`],
];

describe('return_to: where a person may be sent after signing in', () => {
  it.each(ALLOWED)('allows %s, as it came', (v) => expect(validReturnTo(v)).toBe(v));
  it.each(REFUSED)('refuses %s', (_name, v) => expect(validReturnTo(v)).toBeNull());
  it('refuses what is not a string', () => {
    for (const v of [null, undefined, 5, {}, [], ['/team']]) expect(validReturnTo(v)).toBeNull();
  });
  it('has at least 40 rows of table', () => expect(ALLOWED.length + REFUSED.length).toBeGreaterThanOrEqual(40));
  it('refuses a malformed percent sequence instead of throwing', () => expect(validReturnTo('/%E0%A4%A')).toBeNull());
});

describe('History (NYX_HISTORY) and the return_to allowlist', () => {
  const H = `/page/${U}/history`;
  it('/page/<uuid>/history is allowed only while History is on', () => {
    expect(validReturnTo(H, true, true)).toBe(H);
    expect(validReturnTo(H)).toBeNull();
    expect(validReturnTo(H, true, false)).toBeNull();
    expect(validReturnTo(`/page/${U}/%68istory`, true, false)).toBeNull();
  });
  it('the other words of a page stay allowed with it off, and a word that only starts with history is not it', () => {
    for (const to of [`/page/${U}/edit`, `/page/${U}/suggest`, `/page/${U}/history-2`, `/page/${U}/histories`]) expect(validReturnTo(to, true, false)).toBe(to);
  });
  it('with it on nothing else opens up: a query, a deeper path, the wrong case', () => {
    for (const to of [`${H}?v=3`, `${H}/x`, `/page/${U}/History`, `${H}/`, `/page/${U}//history`]) expect(validReturnTo(to, true, true), to).toBeNull();
  });
  it('a signed-out person at History is sent back to it only while it is on (its query dropped, as for any other address)', () => {
    expect(signInHref(H, '?v=3', true, true)).toBe(`/sign-in?return_to=${encodeURIComponent(H)}`);
    expect(signInHref(H, '?v=3', true, false)).toBe('/sign-in');
    expect(signInHref(H, '')).toBe('/sign-in');
  });
});

describe('where a signed-out person is sent', () => {
  it('from a search: back to /search, without the words or the place (the core allows a query only on the consent address)', () => {
    expect(signInHref('/search', '?q=returning+shelving&place=team')).toBe('/sign-in?return_to=%2Fsearch');
  });
  it('to /sign-in with where they were, when that is on the list', () => {
    expect(signInHref('/team')).toBe('/sign-in?return_to=%2Fteam');
    expect(signInHref('/')).toBe('/sign-in?return_to=%2F');
    expect(signInHref(`/page/${U}`, '?saved=1')).toBe(`/sign-in?return_to=${encodeURIComponent(`/page/${U}`)}`); // its query is dropped, the path kept
    expect(signInHref('/oauth/consent', `?req=${TOKEN}`)).toBe(`/sign-in?return_to=${encodeURIComponent(`/oauth/consent?req=${TOKEN}`)}`);
  });
  it('to plain /sign-in when it is not', () => {
    for (const p of ['/nope', '/oauth/consent', '//x', '/page/not-a-uuid']) expect(signInHref(p)).toBe('/sign-in');
  });
});

describe('with Reviews off nothing sends a person back to it', () => {
  it('/reviews and a review fall away; everything else stays', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    for (const p of ['/reviews', `/reviews/${id}`]) {
      expect(validReturnTo(p)).toBe(p);
      expect(validReturnTo(p, false)).toBeNull();
      expect(signInHref(p, '', false)).toBe('/sign-in');
      expect(signInHref(p, '', true)).toBe(`/sign-in?return_to=${encodeURIComponent(p)}`);
    }
    expect(validReturnTo('/team', false)).toBe('/team');
    expect(validReturnTo(`/suggestion/${id}`, false)).toBe(`/suggestion/${id}`);
  });
});
