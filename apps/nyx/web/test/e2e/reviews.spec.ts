import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PAGE, PR, checkedPages, expect, setState, test, violations, writes } from './helpers.ts';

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

