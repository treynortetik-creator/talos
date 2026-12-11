import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, expect, setState, test } from './helpers.ts';

const DARK_BG = 'rgb(11, 20, 22)'; // #0b1416
const LIGHT_BG = 'rgb(243, 246, 246)'; // #f3f6f6
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const stored = (page: Page, v: string) => page.addInitScript((t) => { try { localStorage.setItem('nyx-theme', t); } catch { /* none */ } }, v);
const bg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const attr = (page: Page) => page.evaluate(() => document.documentElement.getAttribute('data-theme'));
/** The gear that is on screen (the side column on a computer, the top bar on a phone). */
const gear = (page: Page) => page.getByRole('button', { name: 'Settings', exact: true }).locator('visible=true');

test.beforeEach(async () => { await setState({}); });

test('dark is the default, light is chosen in the gear, and it stays after a reload and a move to another page', async ({ page }) => {
  await page.goto('/');
  expect(await attr(page)).toBe('dark');
  expect(await bg(page)).toBe(DARK_BG);
  await gear(page).click();
  await page.getByRole('radio', { name: 'Light' }).locator('visible=true').check();
  expect(await attr(page)).toBe('light');
  expect(await page.evaluate(() => localStorage.getItem('nyx-theme'))).toBe('light');
  expect(await bg(page)).toBe(LIGHT_BG);
  await page.reload();
  expect(await attr(page)).toBe('light');
  await page.goto('/team');
  expect(await attr(page)).toBe('light');
  await page.goto(PAGE(1));
  expect(await bg(page)).toBe(LIGHT_BG);
  await gear(page).click();
  await page.getByRole('radio', { name: 'Dark' }).locator('visible=true').check();
  expect(await page.evaluate(() => localStorage.getItem('nyx-theme'))).toBe('dark');
  expect(await bg(page)).toBe(DARK_BG);
});

for (const [value, colour] of [['light', LIGHT_BG], ['dark', DARK_BG]] as const)
  test(`no flash: ${value} is on the page before the app code has loaded`, async ({ page }) => {
    await stored(page, value);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    await page.route('**/_app/**/*.js', async (route) => { await held; await route.continue(); });
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    // drawn with no script of the app run yet: the attribute and the paint are already right
    expect(await attr(page)).toBe(value);
    expect(await bg(page)).toBe(colour);
    release();
    await page.waitForLoadState('networkidle');
    expect(await attr(page)).toBe(value);
  });

test('the inline script runs under the page\'s own policy: a nonce, never unsafe-inline, a new one each time', async ({ request }) => {
  const nonces: string[] = [];
  for (let i = 0; i < 2; i++) {
    const res = await request.get('/sign-in');
    const csp = res.headers()['content-security-policy'] ?? '';
    const html = await res.text();
    const header = /script-src[^;]*'nonce-([^']+)'/.exec(csp)?.[1];
    expect(header, csp).toBeTruthy();
    expect(html).toContain(`<script nonce="${header}">`);
    expect(csp).not.toContain("'unsafe-inline'");
    nonces.push(header!);
  }
  expect(nonces[0]).not.toBe(nonces[1]);
});

test('with scripts off the page is dark by its styles alone (even if light was chosen before), and there is the plain Settings link', async ({ browser, baseURL }) => {
  const ctx = await browser.newContext({ baseURL, javaScriptEnabled: false });
  await ctx.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await ctx.newPage();
  await page.goto('/');
  expect(await attr(page)).toBeNull();
  expect(await bg(page)).toBe(DARK_BG);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
  await expect(page.getByRole('button', { name: 'Settings' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Settings', exact: true }).first()).toBeAttached();
  await ctx.close();
});

test('the gear works by keyboard: Enter opens, arrows choose, Escape closes and gives focus back', async ({ page }) => {
  await page.goto('/');
  const g = gear(page);
  await g.focus();
  await page.keyboard.press('Enter');
  await expect(g).toHaveAttribute('aria-expanded', 'true');
  const dark = page.getByRole('radio', { name: 'Dark' }).locator('visible=true');
  const light = page.getByRole('radio', { name: 'Light' }).locator('visible=true');
  await expect(dark).toBeFocused(); // the one now chosen
  await expect(page.getByText('Appearance').locator('visible=true')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(light).toBeChecked();
  expect(await attr(page)).toBe('light');
  await page.keyboard.press('ArrowUp');
  await expect(dark).toBeChecked();
  expect(await attr(page)).toBe('dark');
  await page.keyboard.press('Escape');
  await expect(g).toHaveAttribute('aria-expanded', 'false');
  await expect(g).toBeFocused();
});

test('a click outside closes it', async ({ page }) => {
  await page.goto('/');
  const g = gear(page);
  await g.click();
  await expect(g).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('main').click({ position: { x: 5, y: 5 } });
  await expect(g).toHaveAttribute('aria-expanded', 'false');
});

test('Tab out of the panel closes it', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari does not Tab to links and buttons by default');
  await page.goto('/');
  const g = gear(page);
  await g.focus();
  await page.keyboard.press('Enter');
  await expect(g).toHaveAttribute('aria-expanded', 'true');
  for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
  await expect(g).toHaveAttribute('aria-expanded', 'false');
});

test('on a phone the panel also holds the way to Settings', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/');
  await gear(page).click();
  await page.getByRole('link', { name: 'Settings', exact: true }).locator('visible=true').click();
  await expect(page).toHaveURL(/\/settings$/);
});

for (const look of ['dark', 'light'] as const)
  for (const [name, path] of [['Home', '/'], ['a page', PAGE(1)], ['Search', '/search?q=returning+shelving'], ['Explore', '/explore'], ['Pages and links', '/explore/graph']] as const)
    test(`axe finds nothing on ${name} in ${look}`, async ({ page }) => {
      await stored(page, look);
      await page.goto(path);
      await page.getByRole('main').waitFor();
      expect(await attr(page)).toBe(look);
      expect(await axe(page)).toEqual([]);
      await gear(page).click(); // and with the panel open
      expect(await axe(page)).toEqual([]);
    });
