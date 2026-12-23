import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { coreLog, expect, plain, setState, test, writes } from './helpers.ts';

test.beforeEach(() => setState());
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const searches = async (): Promise<string[]> => (await coreLog()).filter((l) => l.startsWith('GET /api/search'));
const field = (page: Page) => page.getByLabel('What are you looking for?', { exact: true });
const P = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SHELVING = '/search?q=returning+shelving';
const NONE = '/search?q=visitor+parking+passes&place=team';

test('results: the place, the title as a link, the sentence with its match bold, who and when, and what is wrong with it', async ({ page }) => {
  await page.goto(SHELVING);
  await expect(field(page)).toHaveValue('returning shelving');
  await expect(main(page).locator('p.count')).toHaveText('3 pages');
  const rows = main(page).locator('ul.results > li');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator('p.where')).toHaveText('Company');
  await expect(rows.nth(1).locator('p.where')).toHaveText('My team');
  await expect(rows.nth(2).locator('p.where')).toHaveText('Mine');
  await expect(rows.nth(0).getByRole('link', { name: 'Returns policy' })).toHaveAttribute('href', `/page/${P(3)}`);
  await expect(rows.nth(1).getByRole('link', { name: 'Returns: the window for sending back' })).toHaveAttribute('href', `/page/${P(2)}`);
  await expect(rows.nth(2).getByRole('link', { name: 'Order for the school hall' })).toHaveAttribute('href', `/page/${P(19)}`);
  // the sentence is text, and the match is bold (and only the match)
  await expect(rows.nth(0).locator('.said')).toHaveText('From November 16, 2026, customers can send back unopened shelving within 45 days of delivery.');
  await expect(rows.nth(0).locator('.said strong')).toHaveText(['shelving']);
  await expect(rows.nth(2).locator('.said strong')).toHaveText(['shelving']);
  expect(plain(await rows.nth(0).locator('p.meta').innerText())).toBe('Checked Nov 17, 2026, owner Odette Marsh');
  expect(plain(await rows.nth(2).locator('p.meta').innerText())).toBe('Checked Dec 1, 2026, owner you');
  await expect(rows.nth(0).locator('.chip')).toHaveText(['Disagrees with a page in My team']);
  await expect(rows.nth(1).locator('.chip')).toHaveText(['Disagrees with a page in Company', 'Review 7 days late']);
  await expect(rows.nth(2).locator('.chip')).toHaveCount(0);
  await expect(main(page).getByText('Show more')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  // one request, made by the web server: the browser asks nobody
  expect(await searches()).toEqual(['GET /api/search?q=returning+shelving']);
});

test('Start a page in Mine makes a page of mine from the words and lands on its editor', async ({ page }) => {
  await page.goto(NONE);
  await page.getByRole('button', { name: 'Start a page in Mine' }).click();
  await expect(page).toHaveURL(/\/page\/0{8}-0000-4000-8000-0{9}1\d\d\/edit$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit this page');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('visitor parking passes');
  await expect(page.getByLabel('One line', { exact: true })).toHaveValue('visitor parking passes');
  await expect(page.getByLabel('The page', { exact: true })).toHaveValue('visitor parking passes\n');
  expect(await writes()).toEqual([{ origin: PUBLIC, body: { title: 'visitor parking passes', one_line: 'visitor parking passes', body: 'visitor parking passes\n' } }]);
});

test('words that try to be markup are only words; so are marks that are out of order, overlapping, out of range or inside an emoji', async ({ page }) => {
  await page.goto(`/search?q=${encodeURIComponent('<script>window.__pwned=1</script>')}`);
  await expect(main(page).locator('.none')).toContainText('There\'s no page about "<script>window.__pwned=1</script>" here.');
  await expect(field(page)).toHaveValue('<script>window.__pwned=1</script>');
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await page.goto('/search?q=badmarks');
  const said = main(page).locator('.said');
  await expect(said).toHaveText('<b>x</b> & "q" \u{1F600} end');
  await expect(said.locator('strong')).toHaveText(['<b>x</', '\u{1F600}']);
  await expect(main(page).locator('ul.results b, ul.results script, ul.results img')).toHaveCount(0);
});

test('the next page: "Next [n] pages" keeps the words and the place, and the page says which part it shows', async ({ page }) => {
  await page.goto('/search?q=rota');
  await expect(main(page).locator('p.count')).toHaveText('90 pages');
  await expect(main(page).locator('p.range')).toHaveCount(0);
  await expect(main(page).locator('ul.results > li')).toHaveCount(25);
  const more = main(page).getByRole('link', { name: 'Next 25 pages' });
  await expect(more).toHaveAttribute('href', /^\/search\?q=rota&cursor=[A-Za-z0-9_-]+&from=25$/);
  await more.click();
  await expect(main(page).locator('ul.results > li')).toHaveCount(25);
  await expect(main(page).locator('ul.results > li').first().getByRole('heading')).toHaveText('Rota page 26');
  await expect(main(page).locator('p.range')).toHaveText('26\u201350 of 90');
  await page.goto('/search?q=rota&place=mine');
  await expect(main(page).locator('p.count')).toHaveText('30 pages');
  await expect(main(page).getByRole('link', { name: 'Next 5 pages' })).toHaveAttribute('href', /^\/search\?q=rota&place=mine&cursor=[A-Za-z0-9_-]+&from=25$/); // 25 of 30 are shown
  await main(page).getByRole('link', { name: 'Next 5 pages' }).click();
  await expect(main(page).locator('ul.results > li')).toHaveCount(5);
  await expect(main(page).locator('p.range')).toHaveText('26\u201330 of 30');
  await expect(main(page).getByRole('link', { name: /^Next/ })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

