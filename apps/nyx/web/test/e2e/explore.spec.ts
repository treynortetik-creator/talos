import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, coreLog, expect, setState, test, violations } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const TEAM_ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const COMPANY_ID = '00000000-0000-0000-0000-00000000c0c0';
const asked = async (): Promise<string[]> => (await coreLog()).filter((l) => l.startsWith('GET /api/places'));
const heads = (page: Page, level: number) => main(page).getByRole('heading', { level });

test.beforeEach(() => setState({ shell: 'atlas' }));

test('Explore: one heading, the three places in order, each with its sections and its pages as links', async ({ page }) => {
  await page.goto('/explore');
  await expect(page).toHaveTitle('Explore · Nyx');
  await expect(heads(page, 1)).toHaveText('Explore');
  await expect(main(page)).toContainText('Every page you can read, by place and section.');
  await expect(heads(page, 2)).toHaveText([/^\s*Mine, only you can see this/, /^\s*My team, Atlas/, /^\s*Company, Example Co/]);
  // team: the sections as the team list has them, the pages with none last
  const team = page.locator('section[aria-labelledby="place-team"]');
  await expect(team.getByRole('heading', { level: 3 })).toHaveText([/^Phones/, /^Returns and refunds/, /^Other pages/]);
  await expect(team.getByRole('link', { name: 'Refund limits' })).toHaveAttribute('href', PAGE(41));
  await expect(team.getByText('Who signs off on a large refund.')).toBeVisible();
  await expect(page.locator('section[aria-labelledby="place-company"]').getByRole('link', { name: 'Opening hours' })).toHaveAttribute('href', PAGE(48));
  await expect(page.locator('section[aria-labelledby="place-mine"]').getByRole('link', { name: 'Notes on how I work' })).toHaveAttribute('href', PAGE(5));
  // nothing of the browser's own: the web server asked, with the limits and the session only
  expect((await asked()).filter((l) => !l.includes('section='))).toEqual(expect.arrayContaining(['GET /api/places/mine/pages?limit=100', `GET /api/places/${TEAM_ID}/pages?limit=100`, `GET /api/places/${COMPANY_ID}/pages?limit=100`]));
  expect(await violations()).toEqual([]);
  expect(await axe(page)).toEqual([]);
});

test('a page opens from the tree, and Back lands on the tree', async ({ page }) => {
  await page.goto('/explore');
  await page.locator('section[aria-labelledby="place-team"]').getByRole('link', { name: 'Refund limits' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(41)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund limits');
  // a page of the team has no editor for a member of it: it is a suggestion
  await expect(page.getByRole('link', { name: 'Edit this page' })).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/explore$/);
  await expect(heads(page, 1)).toHaveText('Explore');
});

