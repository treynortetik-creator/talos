import { type Page } from '@playwright/test';
import { PAGE, expect, setState, test } from './helpers.ts';

const DARK_BG = 'rgb(11, 20, 22)'; // #0b1416
const LIGHT_BG = 'rgb(243, 246, 246)'; // #f3f6f6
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

