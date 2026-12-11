import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, coreLog, expect, noSideways, pageNow, setState, test, violations, webSwitch, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const TEAM_ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const COMPANY_ID = '00000000-0000-0000-0000-00000000c0c0';
const WIDTHS = [320, 390, 699, 700, 768, 900, 1280];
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

test('Explore is in the side list on a computer, and an icon beside the gear on a phone (not a sixth tab)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/explore');
  const side = page.getByRole('navigation', { name: 'Main' });
  await expect((await side.getByRole('link').allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim())).toEqual(['Nyx', 'Mine', 'My team', 'Company', 'Search', 'Explore', 'Reviews 3', 'Settings']);
  await expect(side.getByRole('link', { name: 'Explore' })).toHaveAttribute('aria-current', 'page');
  await page.setViewportSize({ width: 390, height: 800 });
  const top = page.locator('header.top');
  await expect(top.getByRole('link', { name: 'Explore' })).toHaveAttribute('href', '/explore');
  await expect(top.getByRole('link', { name: 'Explore' })).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('nav.tabs').getByRole('link')).toHaveCount(5);
  await expect(page.locator('nav.tabs').getByRole('link', { name: 'Explore' })).toHaveCount(0);
});

test('on a 320 px phone the top bar keeps the name, the Explore icon and the gear on one line, each at least 44 square', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/explore');
  const top = page.locator('header.top');
  const boxes = await Promise.all([top.locator('a.brand'), top.getByRole('link', { name: 'Explore' }), top.getByRole('button', { name: 'Settings' })].map((l) => l.boundingBox()));
  for (const b of boxes) expect(b).not.toBeNull();
  const [brand, explore, gear] = boxes as NonNullable<(typeof boxes)[number]>[];
  expect(Math.min(explore!.width, explore!.height)).toBeGreaterThanOrEqual(44);
  expect(Math.min(gear!.width, gear!.height)).toBeGreaterThanOrEqual(44);
  expect(Math.abs(brand!.y + brand!.height / 2 - (explore!.y + explore!.height / 2))).toBeLessThan(4);
  expect(brand!.x + brand!.width).toBeLessThanOrEqual(explore!.x);
  expect(explore!.x + explore!.width).toBeLessThanOrEqual(gear!.x + 1);
  expect(gear!.x + gear!.width).toBeLessThanOrEqual(320);
  expect((await top.boundingBox())!.height).toBeLessThanOrEqual(53);
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
});

test('a long section shows five pages and "See all", which reads that one section of that one place, with the way back', async ({ page }) => {
  await setState({ shell: 'atlas', lists: 'long' });
  await page.goto('/explore');
  const refunds = page.locator('section[aria-labelledby="place-team"]').locator('.group', { hasText: 'Returns and refunds' });
  await expect(refunds.getByRole('listitem')).toHaveCount(5);
  await refunds.getByRole('link', { name: 'See all 14' }).click();
  await expect(page).toHaveURL(/\/explore\?place=team&section=Returns\+and\+refunds$/);
  await expect(heads(page, 2)).toHaveCount(1);
  await expect(heads(page, 2)).toHaveText(/^\s*My team, Atlas/);
  await expect(main(page).getByRole('listitem')).toHaveCount(14);
  expect(await axe(page)).toEqual([]);
  await main(page).getByRole('link', { name: 'Back to all sections' }).click();
  await expect(page).toHaveURL(/\/explore$/);
  await expect(heads(page, 2)).toHaveCount(3);
});

test('the filter is a plain form: it narrows every place, keeps its words in the box, and clears', async ({ page }) => {
  await page.goto('/explore');
  await page.getByRole('searchbox', { name: 'Filter these pages' }).fill('refund');
  await page.getByRole('button', { name: 'Filter' }).click();
  await expect(page).toHaveURL(/\/explore\?q=refund$/);
  await expect(page.getByRole('searchbox', { name: 'Filter these pages' })).toHaveValue('refund');
  await expect(main(page).getByRole('link', { name: 'Refund limits' })).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Refund policy' })).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Weekend cover' })).toHaveCount(0);
  // Mine has nothing about refunds: its place says so, with the words
  await expect(page.locator('section[aria-labelledby="place-mine"]')).toContainText('No page matches "refund".');
  await page.getByRole('link', { name: 'Clear filter' }).click();
  await expect(page).toHaveURL(/\/explore$/);
  await expect(main(page).getByRole('link', { name: 'Weekend cover' })).toBeVisible();
});

test('a place with no pages says so', async ({ page }) => {
  await setState({ shell: 'atlas', lists: 'empty' });
  await page.goto('/explore');
  await expect(main(page).getByText('No pages here yet.')).toHaveCount(3);
  expect(await axe(page)).toEqual([]);
});

test('a person in no team has Mine and the Company only', async ({ page }) => {
  await setState({ shell: 'noteam' });
  await page.goto('/explore');
  await expect(heads(page, 2)).toHaveText([/^\s*Mine/, /^\s*Company/]);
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

test('a page of mine opens from the tree into the editor that already exists, and saves there (one write, the version it was read at)', async ({ page }) => {
  await page.goto('/explore');
  await page.locator('section[aria-labelledby="place-mine"]').getByRole('link', { name: 'Notes on how I work' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(5)}$`));
  await page.getByRole('link', { name: 'Edit this page' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(5)}/edit$`));
  await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
  await page.getByLabel('Title', { exact: true }).fill('Notes on how I work, again');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(5)}$`));
  expect((await pageNow(5)).title).toBe('Notes on how I work, again');
  const w = await writes();
  expect(w).toHaveLength(1);
  expect(w[0]!.body).toMatchObject({ base_version: 1, title: 'Notes on how I work, again' });
});

test.describe('with scripts off', () => {
  test.use({ javaScriptEnabled: false });
  test('the whole tree, its filter and "See all" work', async ({ page }) => {
    await setState({ shell: 'atlas', lists: 'long' });
    await page.goto('/explore');
    await expect(heads(page, 2)).toHaveCount(3);
    await page.getByRole('searchbox', { name: 'Filter these pages' }).fill('returns');
    await page.getByRole('button', { name: 'Filter' }).click();
    await expect(page).toHaveURL(/\/explore\?q=returns$/);
    await main(page).getByRole('link', { name: /^See all/ }).first().click();
    await expect(page).toHaveURL(/section=Returns\+and\+refunds/);
    await expect(main(page).getByRole('link', { name: 'Returns page 01' })).toBeVisible();
  });
});

test.describe('with the switch off (NYX_GRAPH=off)', () => {
  test.beforeEach(() => webSwitch('graphoff'));
  test.afterEach(() => webSwitch('on'));
  test('the entry and the icon are gone, and the address is the shell\'s 404', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Search' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Explore' })).toHaveCount(0);
    const res = await page.goto('/explore');
    expect(res!.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 800 });
    await expect(page.locator('header.top').getByRole('link', { name: 'Explore' })).toHaveCount(0);
    expect((await page.goto('/explore/graph'))!.status()).toBe(404);
  });
});

for (const path of ['/explore', '/explore?place=team&section=Phones']) {
  test(`${path}: no sideways scroll from 320 to 1280, no console error`, async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
}
