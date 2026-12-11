import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { coreLog, expect, noSideways, plain, setState, test, violations } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const WIDTHS = [320, 390, 699, 700, 768, 820, 900, 1024, 1280];
const P = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TEAM_ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const COMPANY_ID = '00000000-0000-0000-0000-00000000c0c0';
const field = (page: Page) => page.getByRole('searchbox', { name: /^Search in/ });
const filters = (page: Page) => page.getByRole('group', { name: 'Pages to show' });
const section = (page: Page, name: string) => main(page).getByRole('region', { name });
const asked = async (): Promise<string[]> => (await coreLog()).filter((l) => l.startsWith('GET /api/places'));
const curator = () => setState({ shell: 'atlas' });
const member = () => setState({ shell: 'atlasmember' });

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

test('a section is a table of its pages: the columns, the owner as "You", the checked date, and the review label', async ({ page }) => {
  await curator();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/team');
  const returns = section(page, 'Returns and refunds');
  await expect(returns.getByRole('columnheader')).toHaveText(['Page', 'Owner', 'Checked', 'Review']);
  const rows = returns.locator('tbody tr');
  await expect(rows).toHaveCount(3);
  // sorted by title: Refund letters, Refund limits, Return labels
  await expect(rows.nth(0).getByRole('link')).toHaveText('Refund letters');
  await expect(rows.nth(0).getByRole('link')).toHaveAttribute('href', `/page/${P(42)}`);
  await expect(rows.nth(0)).toContainText('The three letters we send, and when.');
  await expect(rows.nth(0).locator('td.owner bdi')).toHaveText('Ben');
  expect(plain(await rows.nth(0).locator('td.checked').innerText())).toBe('Oct 12, 2026');
  await expect(rows.nth(0).locator('.chip')).toHaveText('Due in 7 days');
  await expect(rows.nth(0).locator('.chip')).toHaveClass(/chip-amber/);
  await expect(rows.nth(1).locator('td.owner bdi')).toHaveText('You');
  expect(plain(await rows.nth(1).locator('.chip').innerText())).toBe('By Feb 20, 2027'); // (not this year: the year is said)
  await expect(rows.nth(1).locator('.chip')).not.toHaveClass(/chip-amber/);
  await expect(rows.nth(2).locator('td.owner bdi')).toHaveText('Alex Example');
  const phones = section(page, 'Phones').locator('tbody tr');
  // sorted by title: Old checklist, Phone greeting, Weekend cover
  await expect(phones.nth(0).locator('.chip')).toHaveText('7 days late');
  await expect(phones.nth(0).locator('.chip')).toHaveClass(/chip-amber/);
  await expect(phones.nth(1).locator('.chip')).toHaveText('Due in 1 day');
  await expect(phones.nth(1).locator('.chip')).toHaveClass(/chip-amber/);
  expect(plain(await phones.nth(2).locator('.chip').innerText())).toBe('By Feb 3, 2027');
  await expect(section(page, 'Other pages').getByRole('link', { name: 'Team handbook' })).toBeVisible();
  // the link is 44 tall
  expect((await rows.nth(0).getByRole('link').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await axe(page)).toEqual([]);
});

test('as a member the button is "Suggest a new page", and "Yours" counts mine', async ({ page }) => {
  await member();
  await page.goto('/team');
  await expect(main(page).getByRole('link', { name: 'Suggest a new page' })).toHaveAttribute('href', '/team/new');
  await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveCount(0);
  await expect(filters(page).getByRole('link', { name: /^Yours/ })).toHaveText('Yours, 2');
  await expect(section(page, 'Phones').locator('tbody tr').filter({ hasText: 'Weekend cover' }).locator('td.owner bdi')).toHaveText('You');
  expect(await axe(page)).toEqual([]);
});

test('Company: its own header and search; a company curator adds, anyone else suggests', async ({ page }) => {
  await curator();
  await page.goto('/company');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Company');
  await expect(main(page)).toContainText('Example Co, 3 pages. Everyone here can read them. Page owners decide on changes.');
  await expect(main(page).getByText('Search in Company', { exact: true })).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveAttribute('href', '/company/new');
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Basics', 'Other pages']);
  await expect(filters(page).getByRole('link')).toHaveText(['All, 3', 'Review due, 1', 'Yours, 3']);
  expect(await asked()).toEqual([`GET /api/places/${COMPANY_ID}`, `GET /api/places/${COMPANY_ID}/pages?limit=100`]);
  for (const shell of ['atlasteamonly', 'atlasmember']) {
    await setState({ shell });
    await page.goto('/company');
    await expect(main(page).getByRole('link', { name: 'Suggest a new page' })).toHaveAttribute('href', '/company/new');
    await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveCount(0);
  }
  expect(await axe(page)).toEqual([]);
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

test('searching in the list: "[n] pages with "[words]" in My team", and the filters keep the words', async ({ page }) => {
  await curator();
  await page.goto('/team');
  await field(page).fill('refund');
  await field(page).press('Enter');
  await expect(page).toHaveURL(/\/team\?q=refund$/);
  await expect(field(page)).toHaveValue('refund');
  await expect(main(page)).toContainText('2 pages with "refund" in My team');
  await expect(main(page).locator('tbody tr')).toHaveCount(2);
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Returns and refunds']);
  await expect(filters(page).getByRole('link', { name: 'All, 7' })).toHaveAttribute('href', '/team?q=refund');
  await expect(filters(page).getByRole('link', { name: 'Yours, 3' })).toHaveAttribute('href', '/team?q=refund&show=yours');
  await filters(page).getByRole('link', { name: 'Yours, 3' }).click();
  await expect(main(page)).toContainText('1 page with "refund" in My team');
  await expect(field(page)).toHaveValue('refund');
  expect(await axe(page)).toEqual([]);
  const log = await asked();
  expect(log).toContain(`GET /api/places/${TEAM_ID}/pages?q=refund&limit=100`);
  expect(log).toContain(`GET /api/places/${TEAM_ID}/pages?q=refund&owner=me&limit=100`);
});

test('nothing found: the words, "Look in all places" (to Search) and "Clear the search"', async ({ page }) => {
  await curator();
  await page.goto('/team?q=parking');
  const none = main(page).locator('.none');
  await expect(none.getByRole('heading', { level: 2 })).toHaveText('Nothing in My team about "parking"');
  await expect(none).toContainText('Try another word, or look in every place.');
  await expect(none.getByRole('link', { name: 'Look in all places' })).toHaveAttribute('href', '/search?q=parking');
  await expect(none.getByRole('link', { name: 'Look in all places' })).toHaveClass(/btn-main/);
  await expect(main(page).locator('tbody tr, p.found')).toHaveCount(0);
  await expect(filters(page).getByRole('link')).toHaveText(['All, 7', 'Review due, 3', 'Yours, 3']);
  expect(await axe(page)).toEqual([]);
  await none.getByRole('link', { name: 'Clear the search' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(field(page)).toHaveValue('');
  await page.goto('/team?q=parking');
  await page.getByRole('link', { name: 'Look in all places' }).click();
  await expect(page).toHaveURL(/\/search\?q=parking$/);
  await page.goto('/company?q=parking');
  await expect(main(page).locator('.none h2')).toHaveText('Nothing in Company about "parking"');
});

test('a place with no pages: the plain words, the first-page button, and the way back to Mine', async ({ page }) => {
  await setState({ shell: 'atlas', lists: 'empty' });
  await page.goto('/team');
  await expect(main(page)).toContainText('Atlas. Everyone on the team can read these pages.');
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText('No pages in My team yet');
  await expect(main(page)).toContainText('Team pages hold what your team needs to know. Each one has an owner, a source and a date, so people can trust it.');
  await expect(main(page).getByRole('link', { name: 'Add the first page' })).toHaveAttribute('href', '/team/new');
  await expect(main(page).getByRole('link', { name: 'Add the first page' })).toHaveClass(/btn-main/);
  await expect(main(page).getByRole('link', { name: 'Back to Mine' })).toHaveAttribute('href', '/');
  await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveCount(0);
  await expect(field(page)).toHaveCount(0);
  await expect(filters(page)).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await page.goto('/company');
  await expect(main(page)).toContainText('Example Co. Everyone here can read these pages.');
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText('No Company pages yet');
  await expect(main(page)).toContainText('Company pages hold the facts everyone should be able to rely on. Each one has an owner, a source and a date.');
  await expect(main(page).getByRole('link', { name: 'Add the first page' })).toHaveAttribute('href', '/company/new');
  await setState({ shell: 'atlasmember', lists: 'empty' });
  await page.goto('/company');
  await expect(main(page).getByRole('link', { name: 'Suggest the first page' })).toHaveAttribute('href', '/company/new');
  await page.goto('/team');
  await expect(main(page).getByRole('link', { name: 'Suggest the first page' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test('a long section shows five rows and [See all [n]], which opens that section whole', async ({ page }) => {
  await setState({ shell: 'atlas', lists: 'long' });
  await page.goto('/team');
  const returns = section(page, 'Returns and refunds');
  await expect(returns.locator('tbody tr')).toHaveCount(5);
  const all = returns.getByRole('link', { name: 'See all 14' });
  await expect(all).toHaveAttribute('href', '/team?section=Returns+and+refunds');
  await expect(all).toHaveAccessibleDescription('Returns and refunds');
  await expect(section(page, 'Phones').getByRole('link', { name: /^See all/ })).toHaveCount(0);
  await expect(section(page, 'Phones').locator('tbody tr')).toHaveCount(2);
  expect(await axe(page)).toEqual([]);
  await all.click();
  await expect(page).toHaveURL(/\/team\?section=Returns\+and\+refunds$/);
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Returns and refunds']);
  await expect(main(page).locator('tbody tr')).toHaveCount(14);
  await expect(main(page).getByRole('link', { name: /^See all/ })).toHaveCount(0);
  await expect(filters(page).getByRole('link', { name: 'All, 16' })).not.toHaveAttribute('aria-current', 'true');
  expect(await axe(page)).toEqual([]);
  await main(page).getByRole('link', { name: 'Back to all sections' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Phones', 'Returns and refunds']);
});

test('150 pages: every section has rows, the pages with no section have a See all, and none is drawn empty', async ({ page }) => {
  await setState({ shell: 'atlas', lists: 'big' });
  await page.goto('/team');
  await expect(filters(page).getByRole('link', { name: /^All/ })).toHaveText('All, 150');
  // the core was asked three times: the place, the first hundred, and one more read to find the pages with no section
  expect((await asked()).length).toBe(3);
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Alpha', 'Beta', 'Other pages']);
  for (const [name, total] of [['Alpha', 60], ['Beta', 60], ['Other pages', 30]] as const) {
    await expect(section(page, name).locator('tbody tr')).toHaveCount(5);
    await expect(section(page, name).getByRole('link', { name: `See all ${total}` })).toBeVisible();
  }
  // the first hundred the core gives end inside Beta: its rows and the pages that come after it were still found
  await expect(section(page, 'Other pages').getByRole('link', { name: /^Zeta 0[1-5]$/ })).toHaveCount(5);
  await expect(section(page, 'Other pages').getByRole('link', { name: 'See all 30' })).toHaveAttribute('href', '/team?other=1');
  expect(await axe(page)).toEqual([]);
  await section(page, 'Other pages').getByRole('link', { name: 'See all 30' }).click();
  await expect(page).toHaveURL(/\/team\?other=1$/);
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText(['Other pages']);
  await expect(main(page).locator('tbody tr')).toHaveCount(30);
  await expect(main(page).getByRole('link', { name: 'Zeta 30' })).toBeVisible();
  await expect(main(page).getByRole('link', { name: /^See all/ })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await main(page).getByRole('link', { name: 'Back to all sections' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await section(page, 'Beta').getByRole('link', { name: 'See all 60' }).click();
  await expect(main(page).locator('tbody tr')).toHaveCount(60);
  expect(await asked()).toContain(`GET /api/places/${TEAM_ID}/pages?section=Beta&limit=100`);
});

test('a section longer than the core\'s hundred rows: See all shows a hundred, and More pages the rest', async ({ page }) => {
  await setState({ shell: 'atlas', lists: 'huge' });
  await page.goto('/team?section=Huge');
  await expect(main(page).locator('tbody tr')).toHaveCount(100);
  await expect(main(page).getByRole('link', { name: 'Huge 100', exact: true })).toBeVisible();
  const more = main(page).getByRole('link', { name: 'More pages' });
  await expect(more).toHaveAttribute('href', /^\/team\?section=Huge&cursor=/);
  expect(await axe(page)).toEqual([]);
  await more.click();
  await expect(main(page).locator('tbody tr')).toHaveCount(50);
  await expect(main(page).getByRole('link', { name: 'Huge 150', exact: true })).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'More pages' })).toHaveCount(0);
  await expect(main(page).getByRole('link', { name: 'Back to all sections' })).toHaveAttribute('href', '/team');
});

test('on a phone the owner\'s name says what it is to a screen reader; on a computer the column name does', async ({ page }) => {
  await curator();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/team');
  const cell = section(page, 'Returns and refunds').locator('tbody tr').first().locator('td.owner');
  expect(plain(await cell.evaluate((e) => e.textContent ?? ''))).toBe('Owner Ben');
  const box = (await cell.locator('.owner-label').boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(1);
  await expect(cell.locator('bdi')).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(cell.locator('.owner-label')).toBeHidden();
  await expect(cell.locator('.owner-label')).toHaveCSS('display', 'none');
});

test('with scripts off the lists work: filters and sections are links, the search is a plain form', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: (await import('../mock/constants.ts')).GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlas', lists: 'long' });
  await page.goto('/team');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
  await page.getByRole('link', { name: 'See all 14' }).click();
  await expect(page.locator('tbody tr')).toHaveCount(14);
  await page.goto('/team');
  await page.getByRole('searchbox', { name: /^Search in/ }).fill('weekend');
  await page.getByRole('searchbox', { name: /^Search in/ }).press('Enter');
  await expect(page).toHaveURL(/\/team\?q=weekend$/);
  await expect(page.getByText('1 page with "weekend" in My team')).toBeVisible();
  await page.getByRole('link', { name: /^Review due, \d+$/ }).click();
  await expect(page).toHaveURL(/show=due/);
  await context.close();
});

test('a person in no team: the plainest words, and the way back to Mine; the company still lists', async ({ page }) => {
  await setState({ shell: 'noteam' });
  await page.goto('/team');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText("You're not in a team yet");
  await expect(main(page)).toContainText('Team pages show up here once you are in one.');
  await expect(main(page).getByRole('link', { name: 'Back to Mine' })).toHaveAttribute('href', '/');
  expect(await asked()).toEqual([]);
  expect(await axe(page)).toEqual([]);
  await page.goto('/team/new');
  await expect(page).toHaveURL(/\/team$/);
  await page.goto('/company');
  await expect(main(page).locator('tbody tr')).toHaveCount(3);
});

test('a core that is down, fails or sends what is not the contract ends in the app\'s own words, never a half list', async ({ page }) => {
  for (const lists of ['down', 'failed', 'bad']) {
    await setState({ shell: 'atlas', lists });
    const res = (await page.goto('/team'))!;
    expect(res.status(), lists).toBeGreaterThanOrEqual(500);
    await expect(main(page).locator('tbody tr')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'My team', exact: true }).first()).toBeVisible(); // the shell stays
  }
});

test('after a new page was sent for approval the list says so, once, and only because the server left a note', async ({ page, context }) => {
  await curator();
  await page.goto('/team?sent=1');
  await expect(page.getByRole('status').filter({ hasText: 'Sent' })).toHaveCount(0);
  await context.addCookies([{ name: 'nyx-flash', value: 'sent:Alex Example', url: PUBLIC }]);
  await page.goto('/team');
  await expect(page.getByRole('status').filter({ hasText: 'Sent to Alex Example.' })).toHaveText('Sent to Alex Example. The page shows up in My team when it is approved.');
  expect(await axe(page)).toEqual([]);
  await page.goto('/team');
  await expect(page.getByText('Sent to Alex Example')).toHaveCount(0);
});

test('on a phone the rows are stacked: the title, the one line, then the owner, the date and the label', async ({ page }) => {
  await curator();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto('/team');
  const row = section(page, 'Returns and refunds').locator('tbody tr').first();
  await expect(row.locator('thead')).toHaveCount(0);
  // the column names stay for a screen reader, and take no room
  expect((await section(page, 'Returns and refunds').locator('thead').boundingBox())!.height).toBeLessThanOrEqual(1);
  const [title, one, owner, chip] = await Promise.all([row.getByRole('link').boundingBox(), row.locator('.one').boundingBox(), row.locator('td.owner bdi').boundingBox(), row.locator('.chip').boundingBox()]);
  expect(one!.y).toBeGreaterThan(title!.y);
  expect(owner!.y).toBeGreaterThan(one!.y);
  expect(Math.abs(chip!.y - owner!.y)).toBeLessThan(40);
  expect(plain(await row.locator('td.checked').innerText())).toBe('Checked Oct 12, 2026');
  const btn = (await main(page).getByRole('link', { name: 'Add a page' }).boundingBox())!;
  const col = (await main(page).locator('.list').boundingBox())!;
  expect(btn.width).toBeGreaterThan(col.width - 2); // main actions are full width on a phone
  expect(await axe(page)).toEqual([]);
});

test('from 320 to 1280 wide nothing scrolls sideways, and there are no console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  for (const [shell, lists, path] of [['atlas', 'ok', '/team'], ['atlas', 'long', '/team'], ['atlasmember', 'ok', '/company'], ['atlas', 'empty', '/team'], ['atlas', 'ok', '/team?q=parking'], ['noteam', 'ok', '/team']] as const) {
    await setState({ shell, lists });
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 900 });
      expect(await noSideways(page), `${path} ${lists} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
  expect(errors).toEqual([]);
});
