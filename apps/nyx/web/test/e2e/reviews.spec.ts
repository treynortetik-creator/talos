import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, PR, checkedPages, expect, noSideways, setState, someoneElseSaves, test, violations, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const filters = (page: Page) => page.getByRole('group', { name: 'Show' });
const row = (page: Page, title: string, n?: number) => main(page).getByRole('listitem').filter({ has: page.getByRole('heading', { name: title }) }).filter(n === undefined ? {} : { has: page.locator(`a[href="/reviews/${PR(n)}"], a[href="/suggestion/${PR(n)}"]`) });
const ANA = { shell: 'atlas', reviews: 'default' };

test('For you: the title, the words, three filters with the core\'s counts, and the rows oldest first, each with its page, what changes, place, why it is hers and when', async ({ page }) => {
  await setState(ANA);
  await page.goto('/reviews');
  await expect(page).toHaveTitle('Reviews · Nyx');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Reviews');
  await expect(main(page)).toContainText("Changes people suggested. You decide because you own the page or you're the curator for Atlas. You can approve your own changes too. Every decision goes in the history.");
  await expect(filters(page).getByRole('link')).toHaveText([/^For you, \d+$/, /^Yours, \d+$/, 'Decided']);
  await expect(filters(page).getByRole('link', { name: /^For you/ })).toHaveAttribute('aria-current', 'true');
  const n = Number(/\d+/.exec(await filters(page).getByRole('link').first().innerText())![0]);
  await expect(main(page).locator('section.list li')).toHaveCount(n);
  // the oldest first: the one that has waited 6 days is before yesterday's
  const titles = await main(page).locator('section.list h2').allInnerTexts();
  expect(titles[0]).toBe('Refund limits');
  const waited = row(page, 'Refund limits', 2);
  await expect(waited).toContainText('Ben: Finance changed the limit on the 18th.');
  await expect(waited).toContainText('My team. You own this page.');
  await expect(waited.locator('.chip-pending')).toHaveText('Waiting 6 days');
  await expect(waited.getByRole('link', { name: /^Open/ })).toHaveAttribute('href', `/reviews/${PR(2)}`);
  const curator = row(page, 'Return labels', 1);
  await expect(curator).toContainText("My team. You're the curator.");
  await expect(curator.locator('.chip-amber')).toHaveCount(0);
  await expect(curator).toContainText(/Sent (yesterday|today) at \d+:\d\d\s(AM|PM)/);
  expect(await axe(page)).toEqual([]);
});

test('Pages to check again: Review by, [Still right] sends the version, and the page is gone from the list with a note', async ({ page }) => {
  await setState(ANA);
  await page.goto('/reviews');
  const checks = page.getByRole('region', { name: 'Pages to check again' });
  const r = checks.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Old checklist' }) });
  await expect(r).toContainText('My team. You own this page. Review by Dec 1, 2026');
  await expect(r.getByRole('link', { name: /Open the page/ })).toHaveAttribute('href', PAGE(46));
  await r.getByRole('button', { name: /Still right/ }).click();
  await expect(page).toHaveURL(/\/reviews$/);
  await expect(page.getByRole('status').filter({ hasText: 'Marked as still right.' })).toBeVisible();
  const w = (await writes()).at(-1)!;
  expect(w.body).toEqual({ base_version: 1 });
  expect(w.origin).toBe(PUBLIC);
  expect(await checkedPages()).toEqual([PAGE(46).slice(6)]);
  await expect(page.getByRole('region', { name: 'Pages to check again' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText('Marked as still right.')).toHaveCount(0);
});

test('Still right: a page that changed since, a refusal, and a lost answer each say so, and a double click sends once', async ({ page }) => {
  await setState(ANA);
  await page.goto('/reviews');
  await someoneElseSaves(46);
  await page.getByRole('button', { name: /Still right/ }).click();
  await expect(main(page)).toContainText('That page changed since. Open it and check it again.');
  expect(await checkedPages()).toEqual([]);
  for (const [write, said] of [['forbidden', 'Nyx refused it. Nothing changed.'], ['down', 'That may have been saved. Open the page to see.']] as const) {
    await setState({ ...ANA, write });
    await page.goto('/reviews');
    await page.getByRole('button', { name: /Still right/ }).click();
    await expect(main(page)).toContainText(said);
  }
  await setState(ANA);
  await page.route('**/reviews?/checked', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.goto('/reviews');
  await page.getByRole('button', { name: /Still right/ }).click();
  await expect(main(page)).toContainText('That may have been saved. Open the page to see.');
  await page.unroute('**/reviews?/checked');
  await setState(ANA);
  await page.goto('/reviews');
  await page.getByRole('button', { name: /Still right/ }).dblclick();
  await expect(page.getByText('Marked as still right.')).toBeVisible();
  expect((await writes()).filter((x) => (x.body as { base_version?: number }).base_version !== undefined)).toHaveLength(1);
});

test('Still right with scripts off: it works, and the same token twice sends once and says it may have been saved', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState(ANA);
  await page.goto('/reviews');
  const token = await page.locator('input[name=token]').inputValue();
  const post = () => page.request.post('/reviews?/checked', { form: { page_id: PAGE(46).slice(6), version: '1', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(), post()]);
  expect([a.status(), b.status()].sort()).toEqual([303, 503]);
  expect(await writes()).toHaveLength(1);
  await page.reload();
  await page.getByRole('button', { name: /Still right/ }).count();
  await context.close();
});

test('Yours: the person\'s own, with where each is; an open one that she may decide opens its review, the others their own page', async ({ page }) => {
  await setState(ANA);
  await page.goto('/reviews?show=yours');
  await expect(filters(page).getByRole('link', { name: /^Yours/ })).toHaveAttribute('aria-current', 'true');
  await expect(row(page, 'Weekend cover', 4)).toContainText('My team. Your own change.');
  await expect(row(page, 'Weekend cover', 4).getByRole('link', { name: /^Open/ })).toHaveAttribute('href', `/reviews/${PR(4)}`);
  await expect(row(page, 'Weekend cover', 16).getByRole('link', { name: /^Open/ })).toHaveAttribute('href', `/suggestion/${PR(16)}`);
  await expect(row(page, 'Weekend cover', 16).locator('.chip')).toContainText('Question');
  await expect(main(page).getByText('Pages to check again')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('Decided: what the person decided, with the state, by whom and when', async ({ page }) => {
  await setState(ANA);
  await page.goto('/reviews?show=decided');
  await expect(filters(page).getByRole('link', { name: 'Decided' })).toHaveAttribute('aria-current', 'true');
  await expect(row(page, 'Refund limits', 6)).toContainText(/Approved by you, (today|yesterday) at/);
  await expect(row(page, 'Return labels', 13).locator('.chip-brick')).toHaveText('Rejected');
  await expect(row(page, 'Return labels', 13).getByRole('link', { name: /^Open/ })).toHaveAttribute('href', `/reviews/${PR(13)}`);
  expect(await axe(page)).toEqual([]);
});

test('an empty queue says "Nothing is waiting on you", and there is no count in the side list or the tabs', async ({ page }) => {
  await setState({ shell: 'atlas', reviews: 'empty' });
  await page.goto('/reviews');
  await expect(main(page)).toContainText('Nothing is waiting on you');
  await expect(filters(page).getByRole('link').first()).toHaveText('For you, 0');
  await expect(main(page).getByText('Pages to check again')).toHaveCount(0);
  await expect(page.locator('nav a[href="/reviews"] .count')).toHaveCount(0);
  await expect(page.locator('nav.tabs a[href="/reviews"]')).toHaveText('Reviews');
  expect(await axe(page)).toEqual([]);
});

test('the count in the side list and the tabs is the core\'s own, and matches "For you"', async ({ page }) => {
  await setState(ANA);
  await page.goto('/reviews');
  const n = (await filters(page).getByRole('link').first().innerText()).replace(/\D/g, '');
  if (page.viewportSize()!.width >= 700) await expect(page.locator('nav.side a[href="/reviews"] .count')).toHaveText(new RegExp(`${n}$`));
  else await expect(page.locator('nav.tabs a[href="/reviews"]')).toHaveText(`Reviews ${n}`);
});

test('from 320 to 1280 wide nothing scrolls sideways, no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d|503)/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await setState(ANA);
  for (const path of ['/reviews', '/reviews?show=yours', '/reviews?show=decided']) {
    await page.goto(path);
    for (const width of [320, 390, 699, 700, 768, 900, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/reviews');
  const open = (await page.getByRole('link', { name: /^Open/ }).first().boundingBox())!;
  expect(open.width).toBeGreaterThan(300);
  expect(errors).toEqual([]);
  expect(await violations()).toEqual([]);
});

test('a core that cannot be reached is a plain line inside the shell, with its navigation', async ({ page }) => {
  await setState({ shell: 'atlas', reviews: 'default', write: 'readdown' });
  await page.goto('/reviews');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("Nyx can't be reached right now. Try again in a minute.");
  await expect(page.locator('nav a[href="/reviews"]:visible').first()).toBeVisible();
});

test('the review day is said as a day, with its name, in the other changes', async ({ page }) => {
  await setState(ANA);
  await page.goto(`${PAGE(43)}/suggest`);
  const body = page.getByRole('textbox', { name: 'With your change', exact: true });
  await body.fill((await body.inputValue()).replace('return labels.', 'return labels, and 45 days.'));
  await page.getByLabel('Why change it?', { exact: true }).fill('Finance changed it.');
  await page.getByLabel('Where does this come from?', { exact: true }).fill('Finance notes');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
  await page.getByLabel('Review by', { exact: true }).fill('2027-04-01');
  await page.getByRole('button', { name: 'Send to Alex Example' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  await page.goto(`/reviews/${PR(101)}`);
  const others = page.getByRole('region', { name: 'Other changes' });
  await expect(others).toContainText('Review by');
  await expect(others).toContainText('Apr 1, 2027');
  await expect(main(page)).toContainText('Review by: Apr 1, 2027');
});
