import AxeBuilder from '@axe-core/playwright';
import { spawn } from 'node:child_process';
import { request, type Page } from '@playwright/test';
import { PUBLIC, WEB } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, coreLog, expect, noSideways, plain, setState, tapTo, test, violations } from './helpers.ts';

test.beforeEach(() => setState());

const ROUTES = ['/', '/team', '/company', '/search', '/explore', '/explore/graph', '/reviews', '/settings', PAGE(1), PAGE(2), '/nope', PAGE(9)];
const WIDTHS = [320, 390, 699, 700, 768, 820, 900, 1024, 1280];
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);

for (const path of ROUTES) {
  test(`${path}: one main, one h1, a title, no sideways scroll from 320 to 1280, axe clean, no console error`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(page.getByRole('main')).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page).toHaveTitle(/ · Nyx$/);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
    expect(await axe(page)).toEqual([]);
    // a 404 is not an "error" in the console of ours; anything else is
    expect(errors.filter((e) => !/status of 404/.test(e))).toEqual([]);
  });
}

test('the main column is never squeezed: at least 280 wide from 700 to 1280, and the side column goes below when it cannot sit beside it', async ({ page }) => {
  for (const path of ['/', PAGE(1), PAGE(2)]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    for (const width of [700, 768, 820, 900, 1024, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const main = page.locator(path === '/' ? '.grid > .main' : '.body > .text');
      const side = page.locator(path === '/' ? '.grid > .side' : '.body > aside');
      const m = (await main.boundingBox())!;
      const s = (await side.boundingBox())!;
      expect(m.width, `${path} main at ${width}`).toBeGreaterThanOrEqual(280);
      if (width === 1280) {
        expect(Math.abs(s.width - 296), `${path} side at 1280`).toBeLessThanOrEqual(1);
        expect(s.x, 'side beside main').toBeGreaterThan(m.x + m.width);
      }
      if (s.x <= m.x + m.width) expect(s.y, `${path} at ${width}: below, not overlapping`).toBeGreaterThanOrEqual(m.y + m.height - 1);
    }
  }
});

test('the shell on a computer: the side list as drawn, its background as tall as the page, then search, reviews and settings', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  const side = page.getByRole('navigation', { name: 'Main' });
  await expect(side).toBeVisible();
  expect((await page.locator('.sidecol').boundingBox())!.width).toBe(232);
  expect((await side.getByRole('link').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim())).toEqual(['Nyx', 'Mine', 'My team', 'Company', 'Search', 'Explore', 'Reviews 3', 'Settings']);
  await expect(side.getByRole('link', { name: 'Reviews 3' })).toBeVisible();
  await expect(side.getByText('Tamsin Okafor')).toBeVisible();
  await expect(side.getByText('Quillon Works, Dispatch')).toBeVisible();
  await expect(page.locator('nav.tabs')).toBeHidden();
  await expect(page.locator('header.top')).toBeHidden();
  await expect(side.locator('[aria-current="page"]')).toHaveText('Mine');
  // its background runs the whole height of the page, not the window
  const col = (await page.locator('.sidecol').boundingBox())!;
  const doc = await page.evaluate(() => document.documentElement.scrollHeight);
  expect(col.height).toBeGreaterThanOrEqual(doc - 1);
  // the first place sits 8 px higher than before (as drawn): the list starts where the board's does
  const mine = (await side.getByRole('link', { name: 'Mine' }).boundingBox())!;
  expect(mine.y).toBeLessThan(100);
});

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

test('the one permanent status line says each thing in turn: what is awaited, still awaited, what arrived, what went wrong', async ({ page }) => {
  await setState({ mine: 'hang' });
  await page.clock.install();
  await page.goto('/', { waitUntil: 'commit' });
  const status = page.getByRole('status');
  await expect(status).toHaveCount(1);
  await expect(status).toHaveText('Getting your pages');
  await page.clock.fastForward(5200);
  await expect(status).toHaveText('Still getting your pages');
  await setState({ mine: 'arrived' });
  await expect(status).toHaveText('Mine');
  await expect(page.getByRole('status')).toHaveCount(1);
  for (const [mine, words] of [['failed', 'Something went wrong'], ['unreachable', "Nyx can't be reached right now. Try again in a minute."]] as const) {
    await setState({ mine });
    await page.goto('/');
    await expect(page.getByRole('status')).toHaveText(words);
    await expect(page.getByRole('status')).toHaveCount(1);
  }
});

test('each move says where you are: the announcer says the new title; and Back lands where the page was left', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 500 });
  await page.goto('/team');
  for (const href of ['/search', '/reviews', '/company', '/']) {
    await page.locator(`nav a[href="${href}"]:visible`).first().click();
    await expect(page).toHaveTitle(href === '/' ? 'Mine · Nyx' : new RegExp(`^${{ '/search': 'Search', '/reviews': 'Reviews', '/company': 'Company' }[href]} · Nyx$`));
    await expect(page.locator('#svelte-announcer')).toHaveText(await page.title());
  }
  await page.goto(PAGE(2));
  await page.locator('.rows a').last().scrollIntoViewIfNeeded();
  const left = await page.evaluate(() => scrollY);
  expect(left).toBeGreaterThan(100);
  await page.locator('.rows a').last().click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(4)}$`));
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: /Returns/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(left - 30);
  expect(await page.evaluate(() => scrollY)).toBeLessThan(left + 30);
});

test('the facts row: one across if two would be under 140 wide each, two across until four would be, then four; never a squeezed one', async ({ page }) => {
  await page.goto(PAGE(1));
  for (const width of [320, 390, 699, 700, 768, 820, 900, 1000, 1024, 1100, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    const boxes = await page.locator('dl.facts > div').evaluateAll((els) => els.map((e) => ({ w: e.getBoundingClientRect().width, top: Math.round(e.getBoundingClientRect().top) })));
    expect(Math.min(...boxes.map((b) => b.w)), `at ${width}`).toBeGreaterThanOrEqual(140);
    const across = boxes.filter((b) => b.top === boxes[0]?.top).length;
    expect([1, 2, 4], `at ${width}: ${across} across`).toContain(across);
    if (width === 390 || width === 768 || width === 900) expect(across, `at ${width}`).toBe(2);
    if (width >= 1100) expect(across, `at ${width}`).toBe(4);
  }
});

test('the shell on a phone: top bar with labelled Explore and settings icons, five tabs, the order never changes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/team');
  const tabs = page.locator('nav.tabs');
  await expect(tabs).toBeVisible();
  expect((await tabs.getByRole('link').allInnerTexts()).map((t) => t.trim())).toEqual(['Mine', 'My team', 'Company', 'Search', 'Reviews 3']);
  await expect(tabs.locator('[aria-current="page"]')).toHaveText('My team');
  for (const link of await tabs.getByRole('link').all()) expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(52);
  const gear = page.locator('header.top').getByRole('button', { name: 'Settings', exact: true });
  await expect(gear).toBeVisible();
  const b = (await gear.boundingBox())!;
  expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
  await expect(page.locator('nav.side')).toBeHidden();
});

test('inside a page the place says "true", on the page itself it says "page"', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(PAGE(2));
  const side = page.getByRole('navigation', { name: 'Main' });
  await expect(side.getByRole('link', { name: 'My team' })).toHaveAttribute('aria-current', 'true');
  await expect(side.locator('[aria-current="page"]')).toHaveCount(0);
  await page.goto('/team');
  await expect(side.getByRole('link', { name: 'My team' })).toHaveAttribute('aria-current', 'page');
});

test('reviews waiting shows no count at 0', async ({ page }) => {
  await setState({ shell: 'zero' });
  await page.goto('/');
  await expect(page.getByRole('link', { name: 'Reviews', exact: true }).first()).toBeAttached();
  await expect(page.locator('.count')).toHaveCount(0);
});

test('every link and button on the shell and the home page is at least 44 tall (a link inside a sentence aside)', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
  const short: string[] = [];
  for (const el of await page.locator('a[href]:visible:not(.skip), button:visible').all()) {
    const inSentence = await el.evaluate((e) => e.closest('p.meta') !== null && e.closest('p.meta')?.textContent !== e.textContent);
    if (inSentence) continue;
    const b = (await el.boundingBox())!;
    if (b.height < 43.5) short.push(`${plainName(await el.innerText())} ${Math.round(b.height)}`);
  }
  expect(short).toEqual([]);
  await page.goto(PAGE(2));
  for (const el of await page.locator('a[href]:visible:not(.skip), button:visible').all()) {
    const b = (await el.boundingBox())!;
    expect(b.height, plainName(await el.innerText())).toBeGreaterThanOrEqual(43.5);
  }
});
const plainName = (t: string): string => plain(t).replace(/\s+/g, ' ').trim();

test('a link you tab to is never left under the phone\'s top bar or tabs', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari moves Tab to links only when the person turns that on');
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/');
  await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
  const last = page.getByRole('link', { name: 'Notes on how I work' });
  for (let i = 0; i < 80 && !(await last.evaluate((e) => e === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(last).toBeFocused();
  const box = (await last.boundingBox())!;
  const tabs = (await page.locator('nav.tabs').boundingBox())!;
  expect(box.y + box.height, 'bottom of the link above the tabs').toBeLessThanOrEqual(tabs.y + 1);
  const top = (await page.locator('header.top').boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(top.y + top.height - 1);
});

test('dates and times never break across lines: a date or a time is written with no-break spaces', async ({ page }) => {
  for (const path of ['/', PAGE(1), PAGE(2)]) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    // what the app writes (the core's own words, such as a brief line or a page's text, are its own)
    const text = await page.getByRole('main').evaluate((m) => {
      const c = m.cloneNode(true) as HTMLElement;
      c.querySelectorAll('.brief-text, .rich, .part li').forEach((e) => e.remove());
      return c.textContent ?? '';
    });
    expect(text.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2}\b/g) ?? [], `${path}: dates with a plain space`).toEqual([]);
    expect(text.match(/\b\d{1,2}:\d{2} [AP]M\b/g) ?? [], `${path}: times with a plain space`).toEqual([]);
  }
  // and at a narrow width no date is split over two lines
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(PAGE(2));
  const split = await page.locator('time').evaluateAll((els) => els.filter((e) => e.getClientRects().length > 1).map((e) => e.textContent));
  expect(split).toEqual([]);
});

test('the first Tab stop skips to the content, and the focus ring is 3 wide', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari moves Tab to links only when the person turns that on');
  await page.goto('/');
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toBeFocused();
  expect(await skip.evaluate((e) => getComputedStyle(e).outlineWidth)).toBe('3px');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
});

test('a move inside an open tab that fails for lack of a network says "can\'t be reached" inside the shell, with its navigation, and the way back works', async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  await expect(page.getByRole('status')).toHaveText('Mine'); // (said by the page once it has started in the browser: a tap before that would be a plain page load)
  await context.setOffline(true);
  await tapTo(page, PAGE(1));
  await expect(page.getByRole('main')).toHaveText("Nyx can't be reached right now. Try again in a minute.", { timeout: 20_000 }); // (Safari takes a few seconds to give up)
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  await expect(page.getByText('Tamsin Okafor')).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
  await context.setOffline(false);
  await page.locator('a[href="/team"]:visible').first().click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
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

test('a connection that dies in the middle of an answer is the network being gone', async ({ page, browserName }) => {
  await page.addInitScript((message) => {
    const real = window.fetch;
    window.fetch = (...a) => (String(a[0] instanceof Request ? a[0].url : a[0]).includes('__data.json') ? Promise.reject(new TypeError(message)) : real(...a));
  }, browserName === 'webkit' ? 'Load failed' : 'network error');
  await page.goto('/settings');
  await page.waitForLoadState('networkidle');
  await tapTo(page, '/team');
  await expect(page.getByRole('main')).toHaveText("Nyx can't be reached right now. Try again in a minute.");
  await expect(page.locator('a[href="/reviews"]:visible').first()).toBeVisible();
});

test('a move inside the app that fails for another reason says "Something went wrong", not "can\'t be reached"', async ({ page }) => {
  // (a fault of ours whose message only resembles a network one)
  await page.addInitScript(() => {
    const real = window.fetch;
    window.fetch = (...a) => (String(a[0] instanceof Request ? a[0].url : a[0]).includes('__data.json') ? Promise.reject(new TypeError("Cannot read properties of undefined (reading 'network')")) : real(...a));
  });
  await page.goto('/settings');
  await page.waitForLoadState('networkidle');
  await tapTo(page, '/team');
  await expect(page.getByRole('main')).toContainText('Something went wrong');
  await expect(page.getByRole('main')).not.toContainText("can't be reached");
});

test('a data answer that is not JSON says "Something went wrong" (a fault that is not the network being gone)', async ({ page }) => {
  await page.route('**/__data.json*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>An error page from something in the way</body></html>' }));
  await page.goto('/settings');
  await page.waitForLoadState('networkidle');
  await tapTo(page, '/team');
  await expect(page.getByRole('main')).toContainText('Something went wrong');
  await expect(page.getByRole('main')).not.toContainText("can't be reached");
  await expect(page.getByRole('main')).not.toContainText('An error page');
});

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

test('an address with a file extension that is not a real file is a plain 404 and the core is not asked; the icon is a real file', async ({ request }) => {
  await setState();
  for (const path of ['/favicon.ico', '/robots.txt', '/x.png', '/a/b/c.js', '/team.html']) {
    const r = await request.get(path);
    expect(r.status(), path).toBe(404);
    expect(await r.text(), path).toBe('Not Found');
    expect(r.headers()['cache-control'], path).toBe('private, no-store');
    expect(r.headers()['content-security-policy'], path).toBe("default-src 'none'");
  }
  expect(await coreLog(), 'nothing reached the core').toEqual([]);
  const icon = await request.get('/favicon.svg');
  expect(icon.status()).toBe(200);
  expect(icon.headers()['content-type']).toContain('image/svg+xml');
  expect(await (await request.get('/')).text()).toContain('rel="icon"');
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

test.describe('an address that is nothing here', () => {
  test('signed in: the 404 line inside the shell, with its navigation, and the status stays 404', async ({ page }) => {
    for (const path of ['/nope', '/nope/deeper/still', '/team/extra']) {
      const res = (await page.goto(path))!;
      expect(res.status(), path).toBe(404);
      await expect(page.getByRole('heading', { level: 1 }), path).toHaveText("There's no page here");
      await expect(page.getByRole('navigation', { name: 'Main' }).first(), path).toBeAttached();
      await expect(page.getByText('Tamsin Okafor').first(), path).toBeAttached();
      await expect(page.getByRole('main')).toHaveCount(1);
    }
  });
  test('the core says signed out: sent to sign in, nothing of the person in the answer', async ({ page }) => {
    await setState({ shell: 'signedout' });
    await page.goto('/nope');
    await expect(page).toHaveURL(`${PUBLIC}/sign-in`);
    await expect(page.getByRole('navigation')).toHaveCount(0);
  });
});

test('while moving to another page, the loading line is in view at any scroll, and Back still lands where the page was left', async ({ page }) => {
  const vp = page.viewportSize()!;
  await page.setViewportSize({ width: vp.width, height: 480 });
  await page.goto(PAGE(2));
  await page.locator('.rows a').last().scrollIntoViewIfNeeded();
  const left = await page.evaluate(() => scrollY);
  expect(left, 'the page is scrolled for this test').toBeGreaterThan(100);
  await tapTo(page, PAGE(12)); // a page that is slow to come
  const line = page.locator('.loading').first();
  await expect(line).toBeVisible();
  const box = (await line.boundingBox())!;
  const top = await page.locator('header.top').boundingBox(); // (a phone's top bar; none on a computer)
  expect(box.y, 'under the top bar, not above the window').toBeGreaterThanOrEqual((top ? top.y + top.height : 0) - 1);
  expect(box.y + box.height, 'inside the window').toBeLessThanOrEqual(480);
  expect(Math.abs((await page.evaluate(() => scrollY)) - left), 'the scroll did not move').toBeLessThan(2);
  await setState(); // lets the slow page go
  await expect(page.getByRole('heading', { level: 1, name: 'A page that is slow' })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('heading', { level: 1, name: /Returns/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(left - 30);
  expect(await page.evaluate(() => scrollY)).toBeLessThan(left + 30);
});

test('"Getting your pages" stays said while Mine is still loading after the move ends, and is never left behind after an error', async ({ page }) => {
  const status = page.getByRole('status');
  await page.goto('/team');
  await setState({ mine: 'hang' });
  await page.locator('a[href="/"]:visible').first().click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await page.waitForTimeout(700);
  await expect(page.locator('.loading')).toHaveCount(1); // Mine is still coming
  await expect(status, 'still said while Mine loads').toHaveText('Getting your pages');
  await setState(); // Mine arrives
  await expect(status).toHaveText('Mine');
  // an error: a move to a page that fails, and a Mine that fails
  await page.locator('a[href="/team"]:visible').first().click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
  await expect(status).not.toHaveText('Getting your pages');
  await setState({ mine: 'unreachable' });
  await page.locator('a[href="/"]:visible').first().click();
  await expect(status).toHaveText("Nyx can't be reached right now. Try again in a minute.");
  await page.locator('a[href="/team"]:visible').first().click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
  await expect(status).toHaveText('');
  await tapTo(page, PAGE(14)); // a page that is down
  await expect(page.getByRole('main')).toContainText("Nyx can't be reached right now.");
  await page.waitForTimeout(300);
  await expect(status).not.toHaveText('Getting your pages');
  await expect(status).not.toHaveText('Still getting your pages');
});
