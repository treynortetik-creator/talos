import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { coreLog, expect, setState, test, violations } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const TEAM_ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const field = (page: Page) => page.getByRole('searchbox', { name: /^Search in/ });
const filters = (page: Page) => page.getByRole('group', { name: 'Pages to show' });
const asked = async (): Promise<string[]> => (await coreLog()).filter((l) => l.startsWith('GET /api/places'));
const curator = () => setState({ shell: 'atlas' });

test('My team, as a curator: the header, the button, the field, the filters and the sections', async ({ page }) => {
  await curator();
  await page.goto('/team');
  await expect(page).toHaveTitle('My team · Nyx');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
  await expect(main(page)).toContainText('Atlas, 7 pages. Everyone on the team can read them. Owners and curators decide on changes.');
  await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveAttribute('href', '/team/new');
  await expect(main(page).getByRole('link', { name: 'Suggest a new page' })).toHaveCount(0);
  await expect(field(page)).toHaveValue('');
  await expect(field(page)).toHaveAttribute('placeholder', 'Type a word or two');
  await expect(main(page).getByText('Search in My team', { exact: true })).toBeVisible();
  const f = filters(page);
  await expect(f.getByRole('link')).toHaveText(['All, 7', 'Review due, 3', 'Yours, 3']);
  await expect(f.getByRole('link', { name: 'All, 7' })).toHaveAttribute('aria-current', 'true');
  await expect(f.getByRole('link', { name: 'Review due, 3' })).toHaveAttribute('href', '/team?show=due');
  await expect(f.getByRole('link', { name: 'Yours, 3' })).toHaveAttribute('href', '/team?show=yours');
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Phones', 'Returns and refunds', 'Other pages']);
  expect(await axe(page)).toEqual([]);
  // the browser itself asks nobody: the web server asked the core, twice, with nothing but the words it needs
  expect(await asked()).toEqual([`GET /api/places/${TEAM_ID}`, `GET /api/places/${TEAM_ID}/pages?limit=100`]);
  expect(await violations()).toEqual([]);
});

test('each filter is a link that says which one is pressed; "Review due" and "Yours" narrow the list', async ({ page }) => {
  await curator();
  await page.goto('/team');
  await filters(page).getByRole('link', { name: 'Review due, 3' }).click();
  await expect(page).toHaveURL(/\/team\?show=due$/);
  await expect(filters(page).getByRole('link', { name: 'Review due, 3' })).toHaveAttribute('aria-current', 'true');
  await expect(filters(page).getByRole('link', { name: 'All, 7' })).not.toHaveAttribute('aria-current', 'true');
  await expect(main(page).locator('tbody tr')).toHaveCount(3);
  await expect(main(page).getByRole('link', { name: /^(Refund letters|Phone greeting|Old checklist)$/ })).toHaveCount(3);
  // the counts do not change with the filter
  await expect(filters(page).getByRole('link')).toHaveText(['All, 7', 'Review due, 3', 'Yours, 3']);
  await filters(page).getByRole('link', { name: 'Yours, 3' }).click();
  await expect(page).toHaveURL(/\/team\?show=yours$/);
  await expect(main(page).locator('tbody tr')).toHaveCount(3);
  await expect(main(page).locator('td.owner bdi')).toHaveText(['You', 'You', 'You']);
  await filters(page).getByRole('link', { name: 'All, 7' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(main(page).locator('tbody tr')).toHaveCount(7);
  expect(await axe(page)).toEqual([]);
});

