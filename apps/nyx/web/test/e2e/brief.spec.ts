import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { B } from '../mock/fixtures.ts';
import { coreLog, expect, noSideways, plain, setState, test } from './helpers.ts';

test.beforeEach(() => setState());

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const WIDTHS = [320, 390, 699, 700, 768, 820, 900, 1024, 1280];
const reads = async () => (await coreLog()).filter((l) => l.startsWith('GET /api/briefs'));

test('"Read Monday\'s brief" is a link to that day, and nothing preloads it: Mine reads no brief, and hovering or focusing the link reads none either', async ({ page }) => {
  await setState({ mine: 'stale' });
  await page.goto('/');
  const link = page.getByRole('link', { name: "Read Monday's brief" });
  await expect(link).toHaveAttribute('href', '/brief/2026-12-07');
  expect(await link.evaluate((e) => e.closest('[data-sveltekit-preload-data], [data-sveltekit-preload-code]') === null)).toBe(true);
  expect(await page.evaluate(() => document.querySelector('[data-sveltekit-preload-data], [data-sveltekit-preload-code]') === null)).toBe(true);
  await link.hover();
  await link.focus();
  await page.waitForLoadState('networkidle');
  expect(await reads(), 'no brief is read until one is opened').toEqual([]);
});

test('tapping it opens that brief: its own date, its sources and parts as the card draws them, and no button to make one; the brief is read once, by id, only now', async ({ page }) => {
  await setState({ mine: 'stale' });
  await page.goto('/');
  await page.getByRole('link', { name: "Read Monday's brief" }).click();
  await expect(page).toHaveURL(/\/brief\/2026-12-07$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("Monday's brief");
  await expect(page).toHaveTitle("Monday's brief · Nyx");
  const card = page.getByRole('region', { name: "Monday's brief" });
  expect(plain(await card.innerText())).toContain('Monday, December 7, arrived 6:41 AM');
  for (const t of ['Mail, read up to 6:38 AM', 'Calendar, Dec 7 and Dec 8', 'Meetings failed: signed out.'])
    expect(plain(await card.innerText()), t).toContain(t);
  await expect(card.getByRole('heading', { name: 'Needs you', exact: true })).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Monday, December 7', exact: true, level: 2 })).toBeVisible(); // (under the title, which is the page's h1)
  await expect(card).toContainText('Bram Ostrow asked for a yes or no on the Larkin Road desks.');
  await expect(card.getByRole('link', { name: 'mail, Mon 5:50 AM' })).toHaveAttribute('href', 'https://mail.example.test/m/7');
  // nothing to make for a day that has gone, and nothing that says "today" or "yesterday"
  await expect(page.getByRole('button', { name: /make today/i })).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('button')).toHaveCount(0); // (the gear is the shell's; no reconnect either, for a morning that has gone: nothing drawn that does nothing)
  expect(plain(await card.innerText())).not.toMatch(/\b(today|yesterday)\b/i);
  await expect(page.getByRole('link', { name: 'Mine', exact: true }).first()).toHaveAttribute('href', '/');
  await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached(); // inside the shell
  expect(await reads()).toEqual(['GET /api/briefs?date=2026-12-07', `GET /api/briefs/${B(1)}`]);
});

for (const [path, label] of [['/brief/2026-12-07', 'partial'], ['/brief/2026-12-05', 'arrived'], ['/brief/2026-12-04', 'every source failed'], ['/brief/2026-12-02', 'hostile']] as const)
  test(`${path} (${label}): one main, one h1, a title, no sideways scroll from 320 to 1280, axe clean, no console error, only this site`, async ({ page, baseURL }) => {
    const errors: string[] = [];
    const hosts = new Set<string>();
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => hosts.add(new URL(r.url()).origin));
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(main(page)).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page).toHaveTitle(/ · Nyx$/);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
    expect(await axe(page)).toEqual([]);
    expect(errors).toEqual([]);
    expect([...hosts]).toEqual([baseURL]);
  });

test('a brief where every source failed still draws: each failure with its words, and nothing else', async ({ page }) => {
  await page.goto('/brief/2026-12-04');
  const card = page.getByRole('region', { name: "Friday's brief" });
  await expect(card).toContainText('Mail failed: signed out.');
  await expect(card).toContainText('Chat messages failed.');
  await expect(card).not.toContainText('Timed out'); // the core's own words are never shown
  await expect(card.getByRole('heading', { level: 2 })).toHaveCount(0); // (no parts, so no part headings)
});

test('the person\'s mail and chat, as the assistant wrote them, are only text; a link that is not https is not a link', async ({ page }) => {
  await page.goto('/brief/2026-12-02');
  await expect(main(page)).toContainText('<script>window.__pwned=1</script> **not bold**');
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(main(page).locator('script, img, a[href^="javascript"], a[href^="http:"]')).toHaveCount(0);
  for (const a of await main(page).locator('a[href]').all()) expect(await a.getAttribute('href')).toMatch(/^(\/|https:\/\/)/);
});

test('a day with no brief is a 404 inside the shell; only the day\'s list is read, never a brief', async ({ page }) => {
  const res = (await page.goto('/brief/2026-12-06'))!;
  expect(res.status()).toBe(404);
  await expect(main(page)).toHaveText("There's no page here");
  await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached();
  expect(await reads()).toEqual(['GET /api/briefs?date=2026-12-06']);
});

test('what is not a day is a 404 and the core is not asked about a brief', async ({ page }) => {
  for (const path of ['/brief/monday', '/brief/2026-13-01', '/brief/2026-02-30', '/brief/' + B(1)]) {
    const res = (await page.goto(path))!;
    expect(res.status(), path).toBe(404);
  }
  expect(await reads()).toEqual([]);
});

test('a brief that is for another day than the one asked for is never shown under that date: 404, and it is not even opened', async ({ page }) => {
  const res = (await page.goto('/brief/2026-12-01'))!; // the core answers this day with the brief of Nov 30
  expect(res.status()).toBe(404);
  await expect(main(page)).not.toContainText('Brief for 2026-11-30');
  expect(await reads()).toEqual(['GET /api/briefs?date=2026-12-01']);
});

test('a wrong shape from the core is "Something went wrong" (500), never half a brief, never its words', async ({ page }) => {
  const res = (await page.goto('/brief/2026-12-03'))!;
  expect(res.status()).toBe(500);
  await expect(main(page)).toHaveText('Something went wrong');
});

test('the core down or failing says only our words and the right status; signed out or with access off is sent to /sign-in, with nothing of the person on the way', async ({ page }) => {
  for (const [briefs, code, words] of [['unreachable', 503, "Nyx can't be reached right now. Try again in a minute."], ['failed', 500, 'Something went wrong']] as const) {
    await setState({ briefs });
    const res = (await page.goto('/brief/2026-12-07'))!;
    expect(res.status(), briefs).toBe(code);
    await expect(main(page), briefs).toHaveText(words);
    await expect(main(page)).not.toContainText('secret');
  }
  for (const briefs of ['signedout', 'forbidden']) {
    await setState({ briefs });
    await page.goto('/brief/2026-12-07');
    await expect(page, briefs).toHaveURL(`${PUBLIC}/sign-in`);
    await expect(page.getByRole('heading', { level: 1 }), briefs).toHaveText('Sign in');
    await expect(page.getByRole('navigation'), briefs).toHaveCount(0);
  }
});

test('no cookie: sent to /sign-in, and the core is never asked', async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: PUBLIC });
  const r = await ctx.request.get('/brief/2026-12-07', { maxRedirects: 0 });
  expect(r.status()).toBe(303);
  expect(r.headers().location).toBe('/sign-in');
  expect(await coreLog()).toEqual([]);
  await ctx.close();
});

test("a core with no brief routes yet (404): the earlier-brief page says it is not ready here, and nothing else on Mine breaks", async ({ page }) => {
  await setState({ mine: 'stale', briefs: 'notready' });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
  const link = page.getByRole('link', { name: "Read Monday's brief" }); // (it may stay: it leads to that screen)
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(/\/brief\/2026-12-07$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("That brief isn't ready yet");
  await expect(page).toHaveTitle("That brief isn't ready yet · Nyx");
  await expect(main(page)).toContainText("Nyx can't open earlier briefs on this server yet.");
  await expect(page.getByRole('link', { name: 'Go to Mine' })).toHaveAttribute('href', '/');
  await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached(); // inside the shell
  expect(await axe(page)).toEqual([]);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    expect(await noSideways(page), `at ${width}`).toBeLessThanOrEqual(0);
  }
  await page.getByRole('link', { name: 'Go to Mine' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await expect(page.getByRole('region', { name: "Today's brief hasn't arrived" })).toBeVisible();
});

test('the same 404 on the brief itself (after the day\'s list was found) is the same screen; an empty day is still a plain not found', async ({ page }) => {
  await setState({ briefs: 'notready' });
  expect((await page.goto('/brief/2026-12-05'))!.status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("That brief isn't ready yet");
  await setState({});
  const res = (await page.goto('/brief/2026-12-06'))!; // no brief that day: the core answers an empty list
  expect(res.status()).toBe(404);
  await expect(main(page)).not.toContainText("isn't ready yet");
});
