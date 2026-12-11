// The search slice against the REAL core (seeded by scripts/e2e-seed.ts). Ana is signed in. Words are ones the seed really holds: the company
// pages "Refund policy" and "Refund letters", the Atlas page "Refund limits", and Atlas's "Old checklist" (its review date is long past, so late).
// Nothing is changed except the one page "Start a page in Mine" makes, and that one is deleted again, through the core's own API, in a finally.
import { type APIRequestContext, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('search'), 'NYX_REAL_ROUTES does not list search');

const base = (): string => process.env.NYX_BASE_URL ?? '';
const origin = (): string => new URL(base()).origin;
const core = (): string => process.env.NYX_CORE_URL ?? '';
type Playwright = PlaywrightWorkerArgs['playwright'];
let counter = 0;
/** Letters only, and never a word of the seed: the core finds nothing for it. */
const nonsense = (): string => `zzq${Date.now().toString(36).replace(/[0-9]/g, 'x')}${'abcdefghij'[++counter % 10]}`;

async function signInAs(browser: Browser, handle: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: base() });
  const page = await context.newPage();
  await page.goto(`/auth/dev?user=${handle}&return_to=/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await page.waitForLoadState('networkidle');
  return { context, page };
}

/** A call to the core's API, as the person: the session cookie from their context and the Origin the core checks (the edge does not route /api). */
async function coreFor(playwright: Playwright, context: BrowserContext): Promise<APIRequestContext> {
  const cookie = (await context.cookies(base())).find((c) => c.name === cookieName(base()));
  if (!cookie) throw new Error('the signed-in context has no session cookie');
  return playwright.request.newContext({ baseURL: core(), extraHTTPHeaders: { Origin: origin(), Cookie: `${cookie.name}=${cookie.value}` } });
}

const main = (page: Page) => page.getByRole('main');
const rows = (page: Page) => main(page).locator('ul.results > li');
const row = (page: Page, title: string) => rows(page).filter({ has: page.getByRole('heading', { name: title, exact: true }) });

test.describe('search', () => {
  test('words in the seed find their pages, each with its place, a link, and the match in bold', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      await page.goto('/search?q=refund');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Search');
      await expect(page.getByLabel('What are you looking for?', { exact: true })).toHaveValue('refund');
      const policy = row(page, 'Refund policy');
      await expect(policy).toHaveCount(1);
      await expect(policy.locator('p.where')).toHaveText('Company');
      await expect(policy.getByRole('link', { name: 'Refund policy' })).toHaveAttribute('href', /^\/page\/[0-9a-f-]{36}$/);
      await expect(policy.locator('.said strong').first()).toHaveText(/^refund/i);
      await expect(row(page, 'Refund limits').locator('p.where')).toHaveText('My team');
      await expect(main(page).locator('p.count')).toHaveText(/^\d+ pages?$/);
      // the title opens the page
      await policy.getByRole('link', { name: 'Refund policy' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund policy');
    } finally {
      await context.close();
    }
  });

  test('a place filter keeps the words and narrows the results', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      await page.goto('/search?q=refund');
      const group = page.getByRole('group', { name: 'Places' });
      for (const name of ['All places', 'Mine', 'My team', 'Company']) await expect(group.getByRole('link', { name, exact: true })).toBeVisible();
      await group.getByRole('link', { name: 'My team', exact: true }).click();
      await expect(page).toHaveURL(/q=refund&place=team$/);
      await expect(row(page, 'Refund limits')).toHaveCount(1);
      await expect(row(page, 'Refund policy')).toHaveCount(0);
      await expect(main(page).locator('p.where', { hasText: 'Company' })).toHaveCount(0);
      await page.goto('/search?q=refund&place=company');
      await expect(row(page, 'Refund policy')).toHaveCount(1);
      await expect(row(page, 'Refund limits')).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('a page whose review is long past says how late; the date it was checked and who owns it are told', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      await page.goto('/search?q=checklist');
      const old = row(page, 'Old checklist');
      await expect(old).toHaveCount(1);
      await expect(old.locator('.chip')).toContainText([/^Review \d+ days late$/]);
      await expect(old.locator('p.meta')).toHaveText(/^Checked Mar\s1,\s2031, owner you$/);
    } finally {
      await context.close();
    }
  });

  test('words nothing matches: the none screen with both buttons, and nothing is made by looking', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    try {
      const pagesInMine = async (): Promise<number> => ((await (await api.get('/api/places/mine')).json()) as { page_total: number }).page_total;
      const before = await pagesInMine();
      const words = nonsense();
      await page.goto(`/search?q=${words}&place=team`);
      const none = main(page).locator('.none');
      await expect(none.getByRole('heading', { level: 2 })).toHaveText('Nyx has nothing on this in My team');
      await expect(none).toContainText(`There's no page about "${words}" here.`);
      await expect(none.getByRole('link', { name: 'Look in all places' })).toHaveAttribute('href', `/search?q=${words}`);
      await expect(none.getByRole('button', { name: 'Start a page in Mine' })).toBeVisible();
      // looking made nothing: the same pages in Mine as before, and still none for these words
      await page.reload();
      await expect(main(page).locator('.none')).toBeVisible();
      expect(await pagesInMine()).toBe(before);
    } finally {
      await api.dispose();
      await context.close();
    }
  });

  test('Start a page in Mine makes a page of mine from the words and opens its editor; it is deleted again afterwards', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    let id: string | null = null;
    try {
      const words = nonsense();
      await page.goto(`/search?q=${words}`);
      await main(page).getByRole('button', { name: 'Start a page in Mine' }).click();
      await expect(page).toHaveURL(/\/page\/[0-9a-f-]{36}\/edit$/);
      id = /\/page\/([0-9a-f-]{36})\/edit$/.exec(page.url())?.[1] ?? null;
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit this page');
      await expect(page.getByLabel('Title', { exact: true })).toHaveValue(words);
      await expect(page.getByLabel('One line', { exact: true })).toHaveValue(words);
      await expect(page.getByLabel('The page', { exact: true })).toHaveValue(`${words}\n`);
      const made = await api.get(`/api/pages/${id}`);
      expect(made.status()).toBe(200);
      expect(await made.json()).toMatchObject({ title: words, one_line: words, body: `${words}\n`, version: 1, place: { kind: 'mine' } });
    } finally {
      if (id) {
        const gone = await api.delete(`/api/pages/${id}?base_version=1`);
        expect(gone.status(), 'deleting the page the test made').toBe(200);
      }
      await api.dispose();
      await context.close();
    }
  });
});
