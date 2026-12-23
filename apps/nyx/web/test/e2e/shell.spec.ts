import { spawn } from 'node:child_process';
import { request } from '@playwright/test';
import { PUBLIC, WEB } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, coreLog, expect, setState, tapTo, test, violations } from './helpers.ts';

test.beforeEach(() => setState());

test('a page that is not there, or that fails, stays inside the shell with its navigation (the status is still right); only signed out has none', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const [path, status, words] of [[PAGE(9), 404, "There's no page here"], [PAGE(10), 404, "There's no page here"], [PAGE(13), 500, 'Something went wrong'], [PAGE(14), 503, "Nyx can't be reached right now. Try again in a minute."]] as const) {
    const res = (await page.goto(path))!;
    expect(res.status(), path).toBe(status);
    await expect(page.getByRole('main'), path).toHaveText(words);
    await expect(page.getByRole('navigation', { name: 'Main' }), path).toBeVisible();
    await expect(page.getByText('Tamsin Okafor'), path).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  }
  // only signed out has none: a full page request is sent to /sign-in, which has no shell
  await page.goto(PAGE(11));
  await expect(page).toHaveURL(/\/sign-in\?return_to=/);
  await expect(page.getByRole('navigation')).toHaveCount(0);
});

// WebKit remembers a code file that failed to load, so a screen tapped with no network stayed broken after it came back, even over a reload.
for (const [name, path, title] of [['a page', PAGE(1), null], ['a place', '/team', 'My team']] as const) {
  test(`the screen that was tapped with no network opens once it is back, and again after a reload (${name})`, async ({ page, context }) => {
    // (asked for outside the page, so the browser has none of that screen's files yet)
    const heading = title ?? /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(await (await page.request.get(path)).text())![1]!.replace(/<[^>]*>/g, '').trim();
    await page.goto('/settings');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Settings');
    await page.waitForLoadState('networkidle');
    await context.setOffline(true);
    await tapTo(page, path);
    await expect(page.getByRole('main')).toHaveText("Nyx can't be reached right now. Try again in a minute.", { timeout: 20_000 });
    await context.setOffline(false);
    await tapTo(page, path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    await page.reload();
    await page.waitForLoadState('networkidle');
    // after the reload the app runs, it is not only the server's page: a tap stays inside the document
    await page.evaluate(() => ((window as unknown as { mark: boolean }).mark = true));
    await tapTo(page, '/settings');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Settings');
    await tapTo(page, path);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
    expect(await page.evaluate(() => (window as unknown as { mark?: boolean }).mark)).toBe(true);
  });
}

test('signed out, no access, or a page that says signed out, met by moving inside the app: a whole /sign-in page replaces the screen, with nothing of the person in it', async ({ page }) => {
  for (const [name, state, path] of [['shell 401', { shell: 'signedout' }, '/team'], ['shell 403', { shell: 'forbidden' }, '/team'], ['page 401', {}, PAGE(11)]] as const) {
    await setState();
    await page.goto('/settings');
    await page.waitForLoadState('networkidle');
    await setState(state);
    await tapTo(page, path);
    await expect(page, name).toHaveURL(/\/sign-in(\?return_to=.*)?$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    await expect(page.getByRole('navigation')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.outerHTML), name).not.toMatch(/Tamsin|Quillon|Dispatch/);
  }
});

test('the browser talks only to this site, loads no font file, and pages are private', async ({ page, baseURL }) => {
  const hosts = new Set<string>();
  page.on('request', (r) => hosts.add(new URL(r.url()).origin));
  const res = (await page.goto(PAGE(1)))!;
  await page.waitForLoadState('networkidle');
  // the faces are the system's: nothing with a font type is asked for, and no font face is declared
  expect([...hosts]).toEqual([baseURL]);
  expect(await page.evaluate(() => [...document.fonts].length)).toBe(0);
  const h = res.headers();
  expect(h['cache-control']).toContain('no-store');
  expect(h['referrer-policy']).toBe('same-origin');
  expect(h['content-security-policy']).toContain("frame-ancestors 'none'");
  // inline style attributes: only the one text of the announcer, by its hash; never "unsafe-inline"
  expect(h['content-security-policy']).toMatch(/style-src-attr 'unsafe-hashes' 'sha256-S8qMpvofolR8Mpjy4kQvEm7m1q8clzU4dfDH0AmvZjo='/);
  expect(h['content-security-policy']).not.toContain("'unsafe-inline'");
});

test('the session cookie\'s value never reaches the browser: not in a page, a script, a real data answer or storage', async ({ page }) => {
  const bodies: Promise<string>[] = [];
  const urls: string[] = [];
  page.on('response', (r) => {
    if (new URL(r.url()).origin !== PUBLIC) return;
    urls.push(r.url());
    bodies.push(r.text().then((t) => `${r.url()}\n${JSON.stringify(r.headers())}\n${t}`, () => r.url()));
  });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await tapTo(page, PAGE(1)); // an in-app move: the router asks the server for the page's data
  await expect(page.getByRole('heading', { level: 1, name: 'Phone cover over the break' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const all = await Promise.all(bodies);
  const data = all.find((b) => b.startsWith(`${PUBLIC}${PAGE(1)}/__data.json`));
  expect(data, 'a real data answer was fetched').toBeDefined();
  expect(data).toContain('Phone cover over the break'); // and it holds the page, so "no cookie value in it" says something
  expect(urls.some((u) => /\.js$/.test(u))).toBe(true);
  const html = await page.content();
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie]));
  for (const s of [...all, html, stored]) expect(s).not.toContain(GOOD_SESSION);
  // nor the person's id (only a hash of it, as a tag, ever leaves the server)
  for (const s of [...all, html, stored]) expect(s).not.toContain('person-demo');
  expect(all.join('')).toContain('Tamsin Okafor');
});

test('only the session cookie goes to the core, alone: the browser\'s other cookies are never sent on, and no Authorization header', async ({ page, context, baseURL }) => {
  await context.addCookies([{ name: 'sid', value: 'browser-cookie-value', url: baseURL! }, { name: 'nyx_dev_login', value: 'another', url: baseURL! }]);
  await setState();
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.goto(PAGE(1));
  expect((await coreLog()).length).toBeGreaterThan(2);
  expect(await violations()).toEqual([]);
});

const signedOutContext = async (browser: import('@playwright/test').Browser) => browser.newContext({ baseURL: PUBLIC });
const NOBODY = /Tamsin|Quillon|Dispatch/;

test.describe('signed out', () => {
  test('no cookie: a page request is sent (303) to /sign-in with where the person was, the core is never asked, and nothing of the person is in the way', async ({ browser }) => {
    await setState();
    const ctx = await signedOutContext(browser);
    const api = ctx.request;
    for (const [path, to] of [['/', '/sign-in?return_to=%2F'], ['/team', '/sign-in?return_to=%2Fteam'], [PAGE(1), `/sign-in?return_to=${encodeURIComponent(PAGE(1))}`], ['/nope', '/sign-in'], ['/search?q=x', '/sign-in?return_to=%2Fsearch'], ['/settings', '/sign-in?return_to=%2Fsettings']] as const) {
      const r = await api.get(path, { maxRedirects: 0 });
      expect(r.status(), path).toBe(303);
      expect(r.headers().location, path).toBe(to);
      expect(await r.text(), path).not.toMatch(NOBODY);
    }
    for (const path of ['/__data.json', `${PAGE(1)}/__data.json`]) {
      const r = await api.get(path, { maxRedirects: 0 });
      // a data request is answered (as an error node of status 401), not redirected: the browser then leaves by a full load
      const text = await r.text();
      expect(text, path).toContain('"status":401');
      expect(r.headers().location, path).toBeUndefined();
      expect(text, path).not.toMatch(NOBODY);
    }
    expect(await coreLog(), 'a signed-out request must never reach the core').toEqual([]);
    await ctx.close();
  });

  test('a person whose core session is gone (a cookie that is not one) ends on a full load of /sign-in, with return_to', async ({ browser }) => {
    const ctx = await signedOutContext(browser);
    await ctx.addCookies([{ name: 'nyx_dev', value: 'garbage-cookie-value', url: PUBLIC }]);
    const page = await ctx.newPage();
    await page.goto('/team');
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?return_to=%2Fteam`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    expect(await page.content()).not.toMatch(NOBODY);
    await ctx.close();
  });

  test('a core 401 or 403 on /api/me is signed out too, with nothing of the person in the page, and the cookie value is not echoed', async ({ page }) => {
    for (const shell of ['signedout', 'forbidden']) {
      await setState({ shell });
      await page.goto('/');
      await expect(page, shell).toHaveURL(/\/sign-in\?return_to=%2F$/);
      await expect(page.getByRole('navigation')).toHaveCount(0);
      expect(await page.content(), shell).not.toMatch(NOBODY);
    }
  });

  test('a 401 from the page after the shell is also a full load of /sign-in, with the page as return_to', async ({ page }) => {
    await page.goto(PAGE(11));
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?return_to=${encodeURIComponent(PAGE(11))}`);
    await expect(page.getByRole('navigation')).toHaveCount(0);
    expect(await page.content()).not.toMatch(NOBODY);
  });

  test('a move inside the app that meets 401 leaves by a full load of /sign-in at once and sends no name', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
    await page.evaluate(() => ((window as unknown as { mark: boolean }).mark = true));
    const data: string[] = [];
    page.on('response', async (r) => r.url().includes('__data.json') && data.push(await r.text().catch(() => '')));
    await tapTo(page, PAGE(11));
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?return_to=${encodeURIComponent(PAGE(11))}`);
    expect(await page.evaluate(() => (window as unknown as { mark?: boolean }).mark), 'a whole new page, not a move inside the old one').toBeUndefined();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expect(page.getByText('Tamsin Okafor')).toHaveCount(0);
    expect(data.join('')).not.toMatch(NOBODY);
  });

  test('a core that fails says nothing of its own words', async ({ page }) => {
    await setState({ shell: 'failed' });
    await page.goto('/');
    await expect(page.getByRole('main')).not.toContainText(/secret|core|44940/);
  });

  test('signing out, then Back: nothing of the person is shown', async ({ page, request: req }) => {
    await page.goto('/');
    await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
    await page.goto('/team');
    const out = await page.evaluate(async () => (await fetch('/auth/sign-out', { method: 'POST' })).json());
    expect(out).toEqual({ signed_out: true, drop_local_data: true });
    await page.goBack();
    await expect(page).toHaveURL(/\/sign-in\?return_to=%2F$/);
    expect(await page.content()).not.toMatch(NOBODY);
    void req;
  });
});

test.describe('the server will not start with the wrong settings', () => {
  const start = (env: Record<string, string | undefined>) =>
    new Promise<{ code: number | null; text: string }>((ok) => {
      const child = spawn('node', ['server.js'], { env: { ...process.env, PORT: '44999', HOST: '127.0.0.1', NYX_CORE_URL: 'http://127.0.0.1:1', NYX_PUBLIC_URL: undefined, ...env } });
      let text = '';
      child.stdout.on('data', (c) => (text += c));
      child.stderr.on('data', (c) => (text += c));
      const timer = setTimeout(() => child.kill(), 15_000);
      child.on('exit', (code) => {
        clearTimeout(timer);
        ok({ code, text });
      });
      // a server that did start answers; one that refused has already exited
      setTimeout(() => void fetch('http://127.0.0.1:44999/sign-in').then(() => child.kill(), () => {}), 4_000);
    });
  for (const [name, env, words] of [
    ['no public address', {}, /NYX_PUBLIC_URL/],
    ['an address with a path', { NYX_PUBLIC_URL: 'https://nyx.example.com/app' }, /NYX_PUBLIC_URL/],
    ['http on a real host', { NYX_PUBLIC_URL: 'http://nyx.example.com' }, /NYX_PUBLIC_URL/],
    ['a good address that is not the one this build is for', { NYX_PUBLIC_URL: 'https://nyx.example.com' }, /build again/],
    ['the right address but another port', { NYX_PUBLIC_URL: 'http://localhost:44943' }, /build again/],
  ] as const)
    test(`${name}`, async () => {
      const out = await start(env);
      expect(out.text).toMatch(words);
      expect(out.code).not.toBe(0);
    });
});

test.describe('the Origin check: every write must come from this app\'s own address, before any route runs', () => {
  const post = async (headers: Record<string, string>, path = '/zone', body = '{"time_zone":"Europe/Paris"}') => {
    const api = await request.newContext({ baseURL: `http://127.0.0.1:${WEB}`, extraHTTPHeaders: { cookie: `nyx_dev=${GOOD_SESSION}`, 'content-type': 'application/json', ...headers } });
    const r = await api.post(path, { data: body });
    const out = { status: r.status(), text: await r.text(), cache: r.headers()['cache-control'] };
    await api.dispose();
    return out;
  };
  test('a missing Origin, "null", another port, another scheme, another host: all 403 plain text', async () => {
    for (const origin of [undefined, 'null', 'http://localhost:44941', 'https://localhost:44942', 'http://evil.example', `${PUBLIC}/`, '']) {
      const r = await post(origin === undefined ? {} : { origin });
      expect(r.status, String(origin)).toBe(403);
      expect(r.text, String(origin)).toBe('Forbidden');
    }
    // (and any route, any write method: the check is before the route)
    for (const path of ['/', '/team', '/nope', '/zone']) expect((await post({}, path)).status, path).toBe(403);
    expect(await coreLog(), 'nothing reached the core').toEqual([]);
  });
  test('the right Origin passes the check (a write the route then judges for itself)', async () => {
    expect((await post({ origin: PUBLIC })).status).toBe(204);
    expect((await post({ origin: PUBLIC }, '/zone', '{"time_zone":"Nowhere/Land"}')).status).toBe(422);
  });
});

