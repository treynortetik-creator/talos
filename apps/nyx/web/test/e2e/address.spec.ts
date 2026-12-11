import { readdirSync } from 'node:fs';
import { request } from '@playwright/test';
import { PUBLIC, WEB } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { expect, setState, test } from './helpers.ts';

test.beforeEach(() => setState());

// The web app is asked directly here (not through the front), with a Host header of the test's choosing: it must not matter.
const ask = async (method: 'GET' | 'POST', path: string, headers: Record<string, string> = {}, form?: Record<string, string>) => {
  const api = await request.newContext({ baseURL: `http://127.0.0.1:${WEB}`, extraHTTPHeaders: headers, maxRedirects: 0 });
  const r = method === 'GET' ? await api.get(path) : await api.post(path, { form });
  const out = { status: r.status(), headers: r.headers(), text: await r.text() };
  await api.dispose();
  return out;
};
const SIGNED_IN = { cookie: `nyx_dev=${GOOD_SESSION}` };
const EVIL = { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', forwarded: 'host=evil.example;proto=http' };

test.describe("the app's address is the one it was built for, whatever Host and X-Forwarded-* say", () => {
  test("a form post with the app's own Origin is not refused by SvelteKit's own check, even when Host names another site", async () => {
    for (const extra of [{} as Record<string, string>, EVIL, { host: 'evil.example' }, { 'x-forwarded-host': 'evil.example' }]) {
      const r = await ask('POST', '/team', { ...SIGNED_IN, origin: PUBLIC, ...extra }, { a: 'b' });
      expect(r.text, JSON.stringify(extra)).not.toMatch(/Cross-site/i);
      expect(r.status, JSON.stringify(extra)).not.toBe(403); // our own hook did not refuse it either; the page then answers as it does for a post it has no action for
    }
  });
  test('a form post from another origin is refused by our own hook, a Host that agrees with it changes nothing', async () => {
    for (const origin of ['http://evil.example', 'https://evil.example', 'null']) {
      const r = await ask('POST', '/team', { ...SIGNED_IN, origin, ...EVIL }, { a: 'b' });
      expect(r.status, origin).toBe(403); // by SvelteKit's own check or by our hook, whichever stands first
    }
  });
  test('nothing in an answer names the host the request claimed: not a Location, not the page', async () => {
    for (const path of ['/', '/team', '/sign-in', '/nope', '/team/', '/zone', '/choose-password']) {
      for (const headers of [EVIL, { ...EVIL, ...SIGNED_IN }]) {
        const r = await ask('GET', path, headers);
        expect(JSON.stringify(r.headers) + r.text, path).not.toContain('evil.example');
        const location = r.headers.location;
        if (location) expect(/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(location) ? location.startsWith(PUBLIC) : true, `${path} -> ${location}`).toBe(true);
      }
    }
  });
});

const IMMUTABLE = readdirSync('build/client/_app/immutable', { recursive: true, encoding: 'utf8' }).filter((f) => /\.(js|css)$/.test(f)).map((f) => `/_app/immutable/${f}`);

test.describe('every answer carries the security headers, the ones the adapter gives before any hook included', () => {
  const kinds: [string, string, number, Record<string, string>?][] = [
    ['a page', '/sign-in', 200],
    ['a signed-out redirect', '/team', 303],
    ['an unknown page', '/nope', 404, SIGNED_IN],
    ['a file that is not there (hook)', '/x.png', 404],
    ['the favicon', '/favicon.svg', 200],
    ['a hashed file', IMMUTABLE[0] ?? '/_app/immutable/missing-from-build.js', 200],
    ['the version file', '/_app/version.json', 200],
    ['a hashed file that is not there', '/_app/immutable/nope.js', 404],
    ['an /_app address that is not a file', '/_app/nope', 404],
    ['the public settings file', '/_app/env.js', 200],
  ];
  for (const [name, path, status, headers] of kinds)
    test(`${name}: ${path}`, async () => {
      const r = await ask('GET', path, headers);
      expect(r.status).toBe(status);
      expect(r.headers['referrer-policy']).toBe('same-origin');
      expect(r.headers['x-content-type-options']).toBe('nosniff');
      expect(r.headers['x-frame-options']).toBe('DENY');
      expect(r.headers['content-security-policy']).toBeTruthy();
      if (status === 404) {
        expect(r.headers['cache-control']).toBe('private, no-store');
        // (the app's own 404 page has its page policy; the plain 404s allow nothing to load)
        if (!r.headers['content-type']?.includes('html')) expect(r.headers['content-security-policy']).toContain("default-src 'none'");
      }
    });
  test('the hashed files stay immutable', async () => {
    expect(IMMUTABLE.length).toBeGreaterThan(0);
    for (const f of IMMUTABLE) expect((await ask('GET', f)).headers['cache-control'], f).toContain('immutable');
  });
  test('a write to a static address is refused as before, with the headers too', async () => {
    const r = await ask('POST', '/favicon.svg', { origin: PUBLIC });
    expect(r.status).toBe(405);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
  });
});

test.describe('the edge (the test front) drops what a browser must never say for itself', () => {
  test('Forwarded, X-Forwarded-*, X-Real-IP and Nyx-* from the browser never reach the web app (or the core)', async () => {
    const api = await request.newContext({ baseURL: PUBLIC });
    const said = { forwarded: 'host=evil.example', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', 'nyx-user': 'someone', 'Nyx-Anything': 'x' };
    await api.get('/sign-in?probe=web', { headers: said });
    await api.post('/auth/password', { headers: { ...said, origin: PUBLIC }, form: { username: 'a', password: 'b' }, maxRedirects: 0 });
    const seen = (await (await api.get('/__front/seen')).json()) as { path: string; headers: string[] }[];
    await api.dispose();
    for (const path of ['/sign-in', '/auth/password']) {
      const one = seen.find((s) => s.path === path);
      expect(one, path).toBeTruthy();
      expect(one!.headers.filter((h) => /^(forwarded|x-forwarded-.*|x-real-ip|nyx-.*)$/i.test(h)), path).toEqual([]);
      expect(one!.headers, path).toContain('host');
    }
  });
});
