import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, expect, setState, test, violations } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const list = (page: Page) => page.getByRole('region', { name: 'Pages as a list' });

test.beforeEach(() => setState({ shell: 'atlas' }));

test('Pages and links: the heading, the summary, the three places, and every page in the list as a link', async ({ page }) => {
  await page.goto('/explore/graph');
  await expect(page).toHaveTitle('Pages and links · Nyx');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pages and links');
  await expect(page.locator('#graph-meta')).toHaveText('15 pages, 13 links');
  await expect(main(page).getByRole('heading', { name: 'Places' })).toBeVisible();
  await expect(main(page).locator('.legend li')).toHaveText([/Mine\s+5 pages/, /My team\s+7 pages/, /Company\s+3 pages/]);
  await expect(list(page).getByRole('heading', { level: 3 })).toHaveText([/Mine, only you can see this/, /My team, Atlas/, /Company, Example Co/]);
  await expect(list(page).getByRole('link', { name: 'Refund limits' })).toHaveAttribute('href', PAGE(41));
  expect(await axe(page)).toEqual([]);
  expect(await violations()).toEqual([]);
});

test('a title with markup is only text: nothing runs, nothing becomes an element', async ({ page }) => {
  await page.goto('/explore/graph');
  await expect(list(page).getByText('Notes <img src=x onerror="window.__pwned=1"> and <b>more</b>')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(main(page).locator('img, b')).toHaveCount(0);
});

test('another reader\'s graph never holds the first reader\'s own pages: not in the page, not in what it embeds', async ({ page }) => {
  await page.goto('/explore/graph');
  const ana = await page.content();
  expect(ana).toContain('Notes on how I work');
  await setState({ shell: 'atlasmember' });
  await page.goto('/explore/graph');
  const ben = await page.content();
  for (const word of ['Notes on how I work', 'Phone cover over the break', 'Order for the school hall', 'Bare page']) expect(ben, word).not.toContain(word);
  expect(ben).toContain('Ben private note one');
  // what both may read is in both
  expect(ben).toContain('Refund limits');
});

