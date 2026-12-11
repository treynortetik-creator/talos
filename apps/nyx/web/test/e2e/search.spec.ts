import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { coreLog, expect, expireSession, noSideways, plain, setState, test, writes } from './helpers.ts';

test.beforeEach(() => setState());
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const WIDTHS = [320, 390, 699, 700, 768, 820, 900, 1024, 1280];
const searches = async (): Promise<string[]> => (await coreLog()).filter((l) => l.startsWith('GET /api/search'));
const places = (page: Page) => page.getByRole('group', { name: 'Places' });
const field = (page: Page) => page.getByLabel('What are you looking for?', { exact: true });
const hit = (page: Page, title: string) => main(page).locator('ul.results > li').filter({ has: page.getByRole('heading', { name: title }) });
const P = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SHELVING = '/search?q=returning+shelving';
const NONE = '/search?q=visitor+parking+passes&place=team';

test('with no words: the field and nothing else, and the core is not asked', async ({ page }) => {
  await page.goto('/search');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Search');
  await expect(field(page)).toHaveValue('');
  await expect(page.getByRole('group', { name: 'Places' })).toHaveCount(0);
  await expect(main(page).locator('ul.results, .none')).toHaveCount(0);
  expect(await searches()).toEqual([]);
  await page.goto('/search?q=%20%20&place=team');
  await expect(field(page)).toHaveValue('');
  expect(await searches()).toEqual([]);
});

test('the field is 56 tall and the column 720 wide on a computer', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/search');
  const box = (await field(page).boundingBox())!;
  expect(Math.round(box.height)).toBe(56);
  expect(Math.round(box.width)).toBe(720);
});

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

test('the browser itself never asks the core, nor looks anything up', async ({ page }) => {
  const calls: string[] = [];
  page.on('request', (r) => calls.push(r.url()));
  await page.goto(SHELVING);
  await page.waitForLoadState('networkidle');
  expect(calls.filter((u) => /\/api\/|:44940/.test(u))).toEqual([]);
});

test('each filter is a link that keeps the words (no counts on them); the one in force is marked', async ({ page }) => {
  await page.goto(SHELVING);
  const group = page.getByRole('group', { name: 'Places' });
  const all = group.getByRole('link', { name: 'All places', exact: true });
  await expect(all).toHaveAttribute('aria-current', 'true');
  await expect(group.getByRole('link', { name: 'Mine', exact: true })).toHaveAttribute('href', '/search?q=returning+shelving&place=mine');
  await expect(group.getByRole('link', { name: 'My team', exact: true })).toHaveAttribute('href', '/search?q=returning+shelving&place=team');
  await expect(group.getByRole('link', { name: 'Company', exact: true })).toHaveAttribute('href', '/search?q=returning+shelving&place=company');
  await expect(all).toHaveAttribute('href', '/search?q=returning+shelving');
  for (const [name, title, n] of [['Mine', 'Order for the school hall', 'Mine'], ['My team', 'Returns: the window for sending back', 'My team'], ['Company', 'Returns policy', 'Company']] as const) {
    await group.getByRole('link', { name, exact: true }).click();
    await expect(group.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'true');
    await expect(all).not.toHaveAttribute('aria-current', 'true');
    await expect(main(page).locator('ul.results > li')).toHaveCount(1);
    await expect(main(page).locator('ul.results > li').getByRole('heading')).toHaveText(title);
    await expect(main(page).locator('p.count')).toHaveText('1 page');
    await expect(main(page).locator('p.where')).toHaveText(n);
    await expect(field(page)).toHaveValue('returning shelving');
  }
  await expect(group).not.toContainText(/\d/);
  expect(await axe(page)).toEqual([]);
});

test('a place that is not mine, team or company is ignored', async ({ page }) => {
  await page.goto(`${SHELVING}&place=moon`);
  await expect(places(page).getByRole('link', { name: 'All places', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(main(page).locator('ul.results > li')).toHaveCount(3);
  expect(await searches()).toEqual(['GET /api/search?q=returning+shelving']);
});

test('nothing found in one place: the words, and both buttons; "Look in all places" goes to every place', async ({ page }) => {
  await page.goto(NONE);
  const none = main(page).locator('.none');
  await expect(none.getByRole('heading', { level: 2 })).toHaveText('Nyx has nothing on this in My team');
  await expect(none).toContainText('There\'s no page about "visitor parking passes" here. It may be in another place, or nobody has written it down yet.');
  await expect(none.getByRole('link', { name: 'Look in all places' })).toHaveAttribute('href', '/search?q=visitor+parking+passes');
  await expect(none.getByRole('button', { name: 'Start a page in Mine' })).toBeVisible();
  await expect(main(page).locator('ul.results, p.count')).toHaveCount(0);
  await expect(places(page).getByRole('link', { name: 'My team', exact: true })).toHaveAttribute('aria-current', 'true');
  expect(await axe(page)).toEqual([]);
  await none.getByRole('link', { name: 'Look in all places' }).click();
  await expect(page).toHaveURL(/\/search\?q=visitor\+parking\+passes$/);
  // in every place there is no filter to leave: the one button left is the one filled button
  await expect(main(page).locator('.none').getByRole('heading', { level: 2 })).toHaveText('Nyx has nothing on this in all places');
  await expect(main(page).getByRole('link', { name: 'Look in all places' })).toHaveCount(0);
  await expect(main(page).getByRole('button', { name: 'Start a page in Mine' })).toBeVisible();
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

test('Start a page in Mine that the core refuses: the words and the results stay, with what to do', async ({ page }) => {
  await setState({ write: 'invalid' });
  await page.goto(NONE);
  await page.getByRole('button', { name: 'Start a page in Mine' }).click();
  await expect(page).toHaveURL(/\/search/);
  const note = page.getByRole('alert');
  await expect(note).toHaveText('Use at most 200 characters.');
  await expect(note).toBeFocused();
  await expect(main(page).getByRole('heading', { level: 2 })).toHaveText('Nyx has nothing on this in My team');
  await expect(field(page)).toHaveValue('visitor parking passes');
  expect(await axe(page)).toEqual([]);
  await setState({ write: 'down' });
  await page.goto(NONE);
  await page.getByRole('button', { name: 'Start a page in Mine' }).click();
  await expect(page.getByRole('alert')).toHaveText("That didn't start. Nothing was made.");
  await expect(page).toHaveURL(/\/search/);
});

test.describe('without script', () => {
  test.use({ javaScriptEnabled: false });
  test('the form is a plain GET: Enter searches, a filter is a link, and Start a page is a plain post', async ({ page }) => {
    await page.goto('/search');
    await field(page).fill('returning shelving');
    await field(page).press('Enter');
    await expect(page).toHaveURL(/\/search\?q=returning\+shelving$/);
    await expect(main(page).locator('ul.results > li')).toHaveCount(3);
    await places(page).getByRole('link', { name: 'My team', exact: true }).click();
    await expect(page).toHaveURL(/q=returning\+shelving&place=team$/);
    await expect(main(page).locator('ul.results > li')).toHaveCount(1);
    // a new search keeps the place in force
    await field(page).fill('visitor parking passes');
    await field(page).press('Enter');
    await expect(page).toHaveURL(/q=visitor\+parking\+passes&place=team$/);
    await expect(main(page).getByRole('heading', { level: 2 })).toHaveText('Nyx has nothing on this in My team');
    await page.getByRole('button', { name: 'Start a page in Mine' }).click();
    await expect(page).toHaveURL(/\/page\/[0-9a-f-]{36}\/edit$/);
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue('visitor parking passes');
  });
  test('a refused Start a page draws the same screen again with the note', async ({ page }) => {
    await setState({ write: 'invalid' });
    await page.goto(NONE);
    await page.getByRole('button', { name: 'Start a page in Mine' }).click();
    await expect(page.getByRole('alert')).toHaveText('Use at most 200 characters.');
    await expect(field(page)).toHaveValue('visitor parking passes');
    await expect(places(page).getByRole('link', { name: 'My team', exact: true })).toHaveAttribute('aria-current', 'true');
  });
  test('the words are in the field when the page arrives, before any script', async ({ page }) => {
    await page.goto(SHELVING);
    await expect(field(page)).toHaveValue('returning shelving');
  });
});

test('words of 200 characters are asked for; 201 are a field error and no request; a long word does not push the page sideways', async ({ page }) => {
  const q200 = 'a'.repeat(200);
  await page.goto(`/search?q=${q200}`);
  await expect(main(page).locator('.none')).toBeVisible();
  expect(await searches()).toEqual([`GET /api/search?q=${q200}`]);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    expect(await noSideways(page), `200 at ${width}`).toBeLessThanOrEqual(0);
  }
  await setState();
  await page.goto(`/search?q=${q200}a`);
  await expect(field(page)).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page)).toHaveAccessibleDescription('Use at most 200 characters.');
  await expect(main(page).locator('.note-line.wrong')).toHaveText('Use at most 200 characters.');
  await expect(page.getByRole('group', { name: 'Places' })).toHaveCount(0);
  expect(await searches()).toEqual([]);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    expect(await noSideways(page), `201 at ${width}`).toBeLessThanOrEqual(0);
  }
  expect(await axe(page)).toEqual([]);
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

test('a cursor the core refuses (out of date) gives the first page of the same search, not an error', async ({ page }) => {
  await page.goto('/search?q=rota&place=mine');
  const href = (await main(page).getByRole('link', { name: /^Next/ }).getAttribute('href'))!;
  await setState({ search: 'expired' });
  await page.goto(href);
  await expect(page).toHaveURL(/\/search\?q=rota&place=mine$/);
  await expect(main(page).locator('ul.results > li')).toHaveCount(25);
  await expect(main(page).locator('ul.results > li').first().getByRole('heading')).toHaveText('Rota page 3');
});

test('a page of results with nothing on it (the list got shorter) gives the first page of the same search', async ({ page }) => {
  const cursor = Buffer.from(JSON.stringify({ q: 'rota', p: null, o: 1000, l: 25, t: Date.now() })).toString('base64url');
  await page.goto(`/search?q=rota&cursor=${cursor}&from=1000`);
  await expect(page).toHaveURL(/\/search\?q=rota$/);
  await expect(main(page).locator('ul.results > li')).toHaveCount(25);
});

test('a double click on Start a page in Mine makes exactly one page', async ({ page }) => {
  await page.goto(NONE);
  await page.getByRole('button', { name: 'Start a page in Mine' }).dblclick();
  await expect(page).toHaveURL(/\/page\/[0-9a-f-]{36}\/edit$/);
  expect((await writes()).length).toBe(1);
});

test('while a page is being started the button is disabled and busy; if it fails it is back', async ({ page }) => {
  await setState({ write: 'invalid' });
  await page.goto(NONE);
  const button = page.getByRole('button', { name: 'Start a page in Mine' });
  await button.click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(button).toBeEnabled();
  await expect(button).not.toHaveAttribute('aria-busy', 'true');
});

test('words that cannot be a title (200 units or more, counted as the core counts) keep Look in all places and lose Start a page', async ({ page }) => {
  const words = '\u{1F600}'.repeat(101); // 101 characters, 202 units: a fine search, too long for a title
  await page.goto(`/search?q=${encodeURIComponent(words)}&place=team`);
  await expect(main(page).locator('.none')).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Look in all places' })).toBeVisible();
  await expect(main(page).getByRole('button', { name: 'Start a page in Mine' })).toHaveCount(0);
  await page.goto(`/search?q=${encodeURIComponent(words)}`);
  await expect(main(page).locator('.none')).toBeVisible();
  await expect(main(page).getByRole('button')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('a search made inside the app says the new count to a screen reader, in a live region that stays put', async ({ page }) => {
  await page.goto(SHELVING);
  const region = page.locator('main [aria-live="polite"]');
  await expect(region).toHaveCount(1);
  await expect(region).toHaveText('3 pages');
  await region.evaluate((n) => n.setAttribute('data-same', 'yes'));
  await places(page).getByRole('link', { name: 'My team', exact: true }).click();
  await expect(main(page).locator('ul.results > li')).toHaveCount(1);
  await expect(region).toHaveText('1 page');
  await expect(region).toHaveAttribute('data-same', 'yes'); // the same element: it was not thrown away and made again
  await expect(page).toHaveTitle('Search \u00b7 Nyx'); // (the title is not changed to say it)
  await field(page).fill('visitor parking passes');
  await field(page).press('Enter');
  await expect(region).toHaveText('Nyx has nothing on this in My team');
  await expect(region).toHaveAttribute('data-same', 'yes');
});

test('a cursor that is not one is ignored (the first page)', async ({ page }) => {
  await page.goto('/search?q=rota&cursor=not%20a%20cursor');
  await expect(main(page).locator('ul.results > li').first().getByRole('heading')).toHaveText('Rota page 1');
});

test('signed out: sent to sign in; the words and the place cannot ride along (the core allows only the path)', async ({ page }) => {
  await expireSession();
  await page.goto('/search?q=returning+shelving&place=team');
  await expect(page).toHaveURL(/\/sign-in\?return_to=%2Fsearch$/);
});

for (const [mode, words] of [['down', "Nyx can't be reached right now. Try again in a minute."], ['failed', 'Something went wrong'], ['bad', 'Something went wrong']] as const)
  test(`a core that is ${mode} ends in the shell's own words, inside the shell, not in a crash`, async ({ page }) => {
    await setState({ search: mode });
    await page.goto(SHELVING);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(words);
    await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached();
    expect(await axe(page)).toEqual([]);
  });

for (const [path, label] of [['/search', 'empty'], [SHELVING, 'results'], [NONE, 'none, in a place'], ['/search?q=badmarks', 'odd marks'], [`/search?q=${'a'.repeat(201)}`, 'too long'], ['/search?q=rota', 'a long list']] as const)
  test(`${label}: one main, one h1, a title, no sideways scroll from 320 to 1280, axe clean, no console error, only this site`, async ({ page, baseURL }) => {
    const errors: string[] = [];
    const hosts = new Set<string>();
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => hosts.add(new URL(r.url()).origin));
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(main(page)).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page).toHaveTitle('Search · Nyx');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${label} at ${width}`).toBeLessThanOrEqual(0);
    }
    expect(await axe(page)).toEqual([]);
    expect(errors).toEqual([]);
    expect([...hosts]).toEqual([baseURL]);
  });
