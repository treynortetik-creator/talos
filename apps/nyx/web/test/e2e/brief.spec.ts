import { type Page } from '@playwright/test';
import { B } from '../mock/fixtures.ts';
import { coreLog, expect, plain, setState, test } from './helpers.ts';

test.beforeEach(() => setState());

const main = (page: Page) => page.getByRole('main');
const reads = async () => (await coreLog()).filter((l) => l.startsWith('GET /api/briefs'));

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

test('a brief that is for another day than the one asked for is never shown under that date: 404, and it is not even opened', async ({ page }) => {
  const res = (await page.goto('/brief/2026-12-01'))!; // the core answers this day with the brief of Nov 30
  expect(res.status()).toBe(404);
  await expect(main(page)).not.toContainText('Brief for 2026-11-30');
  expect(await reads()).toEqual(['GET /api/briefs?date=2026-12-01']);
});

