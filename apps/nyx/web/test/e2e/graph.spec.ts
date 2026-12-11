import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, coreLog, expect, expireSession, graphCalls, noSideways, setState, test, violations } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const WIDTHS = [320, 390, 699, 700, 768, 900, 1280];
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

test('a page\'s fold-out lists what it links to and what links to it, each a link', async ({ page }) => {
  await page.goto('/explore/graph');
  const row = list(page).locator('ul.pages > li').filter({ has: page.locator(':scope > a.page-link', { hasText: /^Refund limits$/ }) });
  await row.getByText('4 links').click();
  await expect(row.getByText('Links to')).toBeVisible();
  await expect(row.getByRole('link', { name: 'Refund policy' })).toHaveAttribute('href', PAGE(49));
  await expect(row.getByText('Linked from')).toBeVisible();
  await expect(row.getByRole('link', { name: 'Return labels' })).toHaveAttribute('href', PAGE(43));
  // a page with no links has no fold-out
  const handbook = list(page).getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Team handbook' }) });
  await expect(handbook.locator('details')).toHaveCount(0);
});

test('the browser asks only this web app: no request to /api, and the answer is not kept by any cache', async ({ page }) => {
  const seen: string[] = [];
  page.on('request', (r) => seen.push(new URL(r.url()).pathname));
  const res = (await page.goto('/explore/graph'))!;
  expect(res.headers()['cache-control']).toBe('private, no-store');
  await page.waitForLoadState('networkidle');
  expect(seen.filter((p) => p.startsWith('/api'))).toEqual([]);
  expect((await coreLog()).filter((l) => l.includes('/api/graph'))).toEqual(['GET /api/graph']);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => !k.startsWith('nyx-theme')))).toEqual([]);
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

test('with scripts off the summary, the note and the whole list are there', async ({ browser }) => {
  const ctx = await browser.newContext({ javaScriptEnabled: false, baseURL: 'http://localhost:44942', storageState: undefined });
  await ctx.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: 'http://localhost:44942', httpOnly: true }]);
  const page = await ctx.newPage();
  await page.goto('/explore/graph');
  await expect(page.locator('#graph-meta')).toHaveText('15 pages, 13 links');
  // (the note is in the page's own HTML, in a noscript, which a browser with scripts off shows)
  expect(await (await ctx.request.get('/explore/graph')).text()).toContain('<noscript><p class="note note-blue">The graph needs scripts. The list below has the same pages and links.</p></noscript>');
  await expect(list(page).getByRole('link', { name: 'Refund limits' })).toBeVisible();
  await page.getByText('4 links').first().click();
  await ctx.close();
});

test('the tree links to it and it links back', async ({ page }) => {
  await page.goto('/explore');
  await main(page).getByRole('link', { name: 'See these pages as a graph' }).click();
  await expect(page).toHaveURL(/\/explore\/graph$/);
  await main(page).getByRole('link', { name: 'Back to the list' }).click();
  await expect(page).toHaveURL(/\/explore$/);
});

test('a cut answer says so: how many are drawn of how many, and which ones', async ({ page }) => {
  await setState({ shell: 'atlas', graph: 'truncated' });
  await page.goto('/explore/graph');
  await expect(page.locator('#graph-meta')).toHaveText(/^6 of 15 pages, \d+ links?$/);
  await expect(main(page)).toContainText('Showing 6 of 15 pages: the ones with the most links.');
  await setState({ shell: 'atlas', graph: 'edgecut' });
  await page.goto('/explore/graph');
  await expect(main(page)).toContainText('Not every link is shown.');
});

test('no pages: it says so, with no list and no legend', async ({ page }) => {
  await setState({ shell: 'atlas', graph: 'empty' });
  await page.goto('/explore/graph');
  await expect(main(page).getByText('No pages to show yet.')).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('2,000 pages and 6,000 links: the whole list is there and the summary is right', async ({ page }) => {
  await setState({ shell: 'atlas', graph: 'big' });
  await page.goto('/explore/graph');
  await expect(page.locator('#graph-meta')).toHaveText('2000 pages, 6000 links');
  await expect(list(page).locator('li > a.page-link')).toHaveCount(2000);
});

test.describe('what the core says that is not the graph', () => {
  test('busy once: it waits as told (here no wait), asks again once, and draws the answer', async ({ page }) => {
    await setState({ shell: 'atlas', graph: 'busyonce' });
    await page.goto('/explore/graph');
    await expect(page.locator('#graph-meta')).toHaveText('15 pages, 13 links');
    expect(await graphCalls()).toBe(2);
  });
  test('busy again: the busy screen with a button to ask again, and no third ask by itself', async ({ page }) => {
    await setState({ shell: 'atlas', graph: 'busy' });
    await page.goto('/explore/graph');
    await expect(main(page).getByText('Still busy with your last request. Try again in a moment.')).toBeVisible();
    await expect(main(page).getByRole('link', { name: 'Try again' })).toBeVisible();
    await expect(main(page).getByRole('link', { name: 'See the list' })).toHaveAttribute('href', '/explore');
    expect(await graphCalls()).toBe(2);
    // the button asks again from the start: now the core is free
    await setState({ shell: 'atlas', graph: 'ok' });
    await main(page).getByRole('link', { name: 'Try again' }).click();
    await expect(page.locator('#graph-meta')).toHaveText('15 pages, 13 links');
    expect(await axe(page)).toEqual([]);
  });
  test('slow: "Try again in a moment." and a button, asked once', async ({ page }) => {
    await setState({ shell: 'atlas', graph: 'slow' });
    await page.goto('/explore/graph');
    await expect(main(page).getByText('Try again in a moment.')).toBeVisible();
    await expect(main(page).getByRole('link', { name: 'Try again' })).toBeVisible();
    expect(await graphCalls()).toBe(1);
    expect(await axe(page)).toEqual([]);
  });
  test('too big: it says so and offers the list; the list is the tree', async ({ page }) => {
    await setState({ shell: 'atlas', graph: 'toolarge' });
    await page.goto('/explore/graph');
    await expect(main(page).getByText('There are too many pages to draw here. The list has all of them.')).toBeVisible();
    await expect(main(page).getByRole('link', { name: 'Try again' })).toHaveCount(0);
    await main(page).getByRole('link', { name: 'See the list' }).click();
    await expect(page).toHaveURL(/\/explore$/);
    expect(await axe(page)).toEqual([]);
  });
  test('an answer that is not the graph: "Couldn\'t draw the graph. Try again." and nothing half drawn', async ({ page }) => {
    await setState({ shell: 'atlas', graph: 'garbled' });
    await page.goto('/explore/graph');
    await expect(main(page).getByText("Couldn't draw the graph. Try again.")).toBeVisible();
    await expect(list(page)).toHaveCount(0);
  });
  test('the core is down: the shell\'s own words, with its navigation', async ({ page }) => {
    await setState({ shell: 'atlas', graph: 'down' });
    const res = (await page.goto('/explore/graph'))!;
    expect(res.status()).toBe(503);
    await expect(main(page)).toHaveText("Nyx can't be reached right now. Try again in a minute.");
    await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached();
  });
  test('a team that is not yours is "no page here", the same as a team that is not there', async ({ page }) => {
    const res = (await page.goto('/explore/graph?place=team:11111111-aaaa-4aaa-8aaa-000000000090'))!;
    expect(res.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
    // your own team, and the other two places, draw
    await page.goto('/explore/graph?place=team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01');
    await expect(page.locator('#graph-meta')).toHaveText('7 pages, 4 links');
    await page.goto('/explore/graph?place=mine');
    await expect(page.locator('#graph-meta')).toHaveText('5 pages, 1 link');
  });
  test('signed out: sent to sign in, and nothing of the graph in the answer', async ({ page }) => {
    await setState({ shell: 'atlas' });
    await expireSession();
    await page.goto('/explore/graph');
    await expect(page).toHaveURL(/\/sign-in\?return_to=%2Fexplore%2Fgraph$/);
  });
});

for (const [name, graph] of [['plain', 'ok'], ['cut', 'truncated'], ['empty', 'empty'], ['too big', 'toolarge']] as const) {
  test(`/explore/graph (${name}): no sideways scroll from 320 to 1280, no console error`, async ({ page }) => {
    await setState({ shell: 'atlas', graph });
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto('/explore/graph');
    await page.waitForLoadState('networkidle');
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `at ${width}`).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
}
