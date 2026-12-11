// The My team and Company slice against the REAL core (seeded by scripts/e2e-seed.ts): ana (curator of Atlas and of the company), ben (a member of Atlas), cleo (in no team).
// The pages the seed holds are Atlas's "Refund limits" (Returns, ana), "Weekend cover" and "Old checklist" (Phones; ben and ana; the second's review date is long past),
// and the company's "Refund policy", "Refund letters" and "Opening hours" (Basics), all ana's. Nothing here relies on a count: the numbers on screen are the core's own.
// What a test makes it takes back: a suggestion is withdrawn in a finally, through POST /api/proposals/:id/withdraw. A page a curator PUBLISHES cannot be taken back through
// the API (DELETE /api/pages/:id is for pages in Mine: a team page answers 403 not_yours), so that one test leaves its page, with a title unique to the run, in a database
// the seed resets.
import { type APIRequestContext, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('team'), 'NYX_REAL_ROUTES does not list team');

const base = (): string => process.env.NYX_BASE_URL ?? '';
const origin = (): string => new URL(base()).origin;
const core = (): string => process.env.NYX_CORE_URL ?? '';
type Playwright = PlaywrightWorkerArgs['playwright'];
let counter = 0;
const unique = (what: string): string => `${what} ${Date.now()}-${++counter}`;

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

type Me = { teams: { id: string; name: string }[]; company: { id: string; name: string } };
type Detail = { place: { name: string }; page_total: number; counts: { all: number; review_due: number; yours: number } };
const placeOf = async (api: APIRequestContext, id: string): Promise<Detail> => (await (await api.get(`/api/places/${id}`)).json()) as Detail;
const meOf = async (api: APIRequestContext): Promise<Me> => (await (await api.get('/api/me')).json()) as Me;

const main = (page: Page) => page.getByRole('main');
const section = (page: Page, name: string) => main(page).getByRole('region', { name });
const rowOf = (page: Page, title: string) => main(page).locator('tbody tr').filter({ has: page.getByRole('link', { name: title, exact: true }) });
const filters = (page: Page) => page.getByRole('group', { name: 'Pages to show' });
const WORDS = { link: 'https://example.com/depot/notes', review: '2027-03-15', one: 'What to say when a truck cannot get through.', body: 'Call back by noon the next working day.', source: 'Depot meeting', date: '2026-12-07' };
async function fill(page: Page, title: string, skip: ('source' | 'date')[] = []): Promise<void> {
  await page.getByLabel('Title', { exact: true }).fill(title);
  await page.getByLabel('One line', { exact: true }).fill(WORDS.one);
  await page.getByLabel('The page', { exact: true }).fill(WORDS.body);
  if (!skip.includes('source')) await page.getByLabel('Source', { exact: true }).fill(WORDS.source);
  if (!skip.includes('date')) await page.getByLabel('Source date', { exact: true }).fill(WORDS.date);
}
/** The person's own open proposals with this title (their ids, to take back). */
async function mineWith(api: APIRequestContext, title: string): Promise<string[]> {
  const res = await api.get('/api/proposals?view=mine&state=open&limit=100');
  expect(res.status()).toBe(200);
  return ((await res.json()) as { items: { id: string; title: string }[] }).items.filter((i) => i.title === title).map((i) => i.id);
}
async function withdraw(api: APIRequestContext, title: string): Promise<void> {
  for (const id of await mineWith(api, title)) {
    const r = await api.post(`/api/proposals/${id}/withdraw`, { data: {} });
    expect(r.status(), 'withdrawing the suggestion the test made').toBe(200);
  }
}

test.describe('team', () => {
  test('ana\'s My team: the header from the core\'s own count, the seed\'s sections and pages, her own as "You", and the button of a curator', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    try {
      const me = await meOf(api);
      const detail = await placeOf(api, me.teams[0]!.id);
      await page.goto('/team');
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('My team');
      await expect(main(page)).toContainText(`Atlas, ${detail.page_total} ${detail.page_total === 1 ? 'page' : 'pages'}. Everyone on the team can read them. Owners and curators decide on changes.`);
      await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveAttribute('href', '/team/new');
      await expect(filters(page).getByRole('link')).toHaveText([`All, ${detail.counts.all}`, `Review due, ${detail.counts.review_due}`, `Yours, ${detail.counts.yours}`]);
      await expect(section(page, 'Returns')).toBeVisible();
      await expect(section(page, 'Phones')).toBeVisible();
      await expect(rowOf(page, 'Refund limits').locator('td.owner bdi')).toHaveText('You');
      await expect(rowOf(page, 'Weekend cover').locator('td.owner bdi')).toHaveText('Ben');
      // the seed's review date is long past: late, in amber
      await expect(rowOf(page, 'Old checklist').locator('.chip')).toHaveText(/^\d+ days late$/);
      await expect(rowOf(page, 'Old checklist').locator('.chip')).toHaveClass(/chip-amber/);
      await expect(rowOf(page, 'Refund limits').getByRole('link', { name: 'Refund limits' })).toHaveAttribute('href', /^\/page\/[0-9a-f-]{36}$/);
      // a row opens its page: a shared page, no editor
      await rowOf(page, 'Refund limits').getByRole('link', { name: 'Refund limits' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund limits');
      await expect(main(page).locator('.place')).toHaveText('My team, Atlas');
      await expect(page.getByText('Edit this page')).toHaveCount(0);
      await expect(page.getByText('Delete this page')).toHaveCount(0);
    } finally {
      await api.dispose();
      await context.close();
    }
  });

  test('ben\'s My team: the same pages, his own as "You", and [Suggest a new page]', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ben');
    try {
      await page.goto('/team');
      await expect(main(page).getByRole('link', { name: 'Suggest a new page' })).toHaveAttribute('href', '/team/new');
      await expect(main(page).getByRole('link', { name: 'Add a page' })).toHaveCount(0);
      await expect(rowOf(page, 'Weekend cover').locator('td.owner bdi')).toHaveText('You');
      await expect(rowOf(page, 'Refund limits').locator('td.owner bdi')).toHaveText('Ana');
      await page.getByRole('link', { name: 'Suggest a new page' }).click();
      await expect(page.getByRole('button', { name: 'Suggest a new page' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Publish to My team' })).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test('cleo is in no team: the plain words, and the company still lists', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'cleo');
    try {
      await page.goto('/team');
      await expect(main(page).getByRole('heading', { level: 2 })).toHaveText("You're not in a team yet");
      await page.goto('/company');
      await expect(main(page).getByRole('link', { name: 'Suggest a new page' })).toHaveAttribute('href', '/company/new');
      await expect(rowOf(page, 'Opening hours')).toHaveCount(1);
    } finally {
      await context.close();
    }
  });

  test('the filters and the list\'s own search: found, and nothing found with both ways out', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      await page.goto('/team?show=due');
      await expect(rowOf(page, 'Old checklist')).toHaveCount(1);
      await expect(rowOf(page, 'Refund limits')).toHaveCount(0);
      await expect(filters(page).getByRole('link', { name: /^Review due/ })).toHaveAttribute('aria-current', 'true');
      await page.goto('/team');
      await page.getByRole('searchbox', { name: 'Search in My team' }).fill('refund');
      await page.getByRole('searchbox', { name: 'Search in My team' }).press('Enter');
      await expect(page).toHaveURL(/\/team\?q=refund$/);
      await expect(main(page)).toContainText(/^[\s\S]*\d+ pages? with "refund" in My team/);
      await expect(rowOf(page, 'Refund limits')).toHaveCount(1);
      await expect(rowOf(page, 'Old checklist')).toHaveCount(0);
      await page.goto('/team?q=zzqnothinghere');
      const none = main(page).locator('.none');
      await expect(none.getByRole('heading', { level: 2 })).toHaveText('Nothing in My team about "zzqnothinghere"');
      await expect(none.getByRole('link', { name: 'Look in all places' })).toHaveAttribute('href', '/search?q=zzqnothinghere');
      await none.getByRole('link', { name: 'Clear the search' }).click();
      await expect(page).toHaveURL(/\/team$/);
    } finally {
      await context.close();
    }
  });

  test('Company: ana adds, ben suggests; the company\'s name and the seed\'s pages are the core\'s', async ({ browser, playwright }) => {
    const ana = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, ana.context);
    try {
      const me = await meOf(api);
      const detail = await placeOf(api, me.company.id);
      await ana.page.goto('/company');
      await expect(main(ana.page)).toContainText(`${me.company.name}, ${detail.page_total} ${detail.page_total === 1 ? 'page' : 'pages'}. Everyone here can read them. Page owners decide on changes.`);
      await expect(main(ana.page).getByRole('link', { name: 'Add a page' })).toHaveAttribute('href', '/company/new');
      await expect(section(ana.page, 'Basics').getByRole('link', { name: 'Opening hours' })).toBeVisible();
      await expect(rowOf(ana.page, 'Refund policy')).toHaveCount(1);
    } finally {
      await api.dispose();
      await ana.context.close();
    }
    const ben = await signInAs(browser, 'ben');
    try {
      await ben.page.goto('/company');
      await expect(main(ben.page).getByRole('link', { name: 'Suggest a new page' })).toBeVisible();
      await expect(main(ben.page).getByRole('link', { name: 'Add a page' })).toHaveCount(0);
    } finally {
      await ben.context.close();
    }
  });

  test('a page with no source and no date is not sent: "Two things are missing"', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    const title = unique('Unsent page');
    try {
      await page.goto('/team/new');
      await fill(page, title, ['source', 'date']);
      await page.getByRole('button', { name: 'Publish to My team' }).click();
      await expect(page.getByRole('region', { name: 'Two things are missing' })).toBeVisible();
      await expect(page.getByLabel('Title', { exact: true })).toHaveValue(title);
      await page.goto('/team');
      await expect(rowOf(page, title)).toHaveCount(0);
      expect(await mineWith(api, title)).toEqual([]);
    } finally {
      await api.dispose();
      await context.close();
    }
  });

  test('a curator publishes a new page: it opens, she owns it, it is on the list; a team page cannot be deleted through the API, so it stays', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    const title = unique('Snow days');
    try {
      const me = await meOf(api);
      const before = (await placeOf(api, me.teams[0]!.id)).page_total;
      await page.goto('/team/new');
      await fill(page, title);
      await page.getByLabel('Source link', { exact: true }).fill(WORDS.link);
      await page.getByLabel('Review by', { exact: true }).fill(WORDS.review);
      await page.getByRole('button', { name: 'Publish to My team' }).click();
      await expect(page).toHaveURL(/\/page\/[0-9a-f-]{36}$/);
      const id = /\/page\/([0-9a-f-]{36})$/.exec(page.url())![1]!;
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      await expect(main(page).locator('.place')).toHaveText('My team, Atlas');
      await expect(main(page)).toContainText('You own this page.');
      const made = await api.get(`/api/pages/${id}`);
      expect(made.status()).toBe(200);
      expect(await made.json()).toMatchObject({
        title, one_line: WORDS.one, body: WORDS.body, version: 1, place: { kind: 'team' }, source: { text: WORDS.source, link: WORDS.link, date: WORDS.date }, review: { by: WORDS.review }, owner: { is_me: true },
        last_change: { self_approved: true },
      });
      expect((await placeOf(api, me.teams[0]!.id)).page_total).toBe(before + 1);
      // a section shows its first rows only (other runs share this database), so find the new page by its title
      await page.goto(`/team?q=${encodeURIComponent(title)}`);
      await expect(rowOf(page, title)).toHaveCount(1);
      // taking it back: the core's rule is that only pages in Mine are deleted this way
      const gone = await api.delete(`/api/pages/${id}?base_version=1`);
      expect([200, 403]).toContain(gone.status());
      if (gone.status() === 403) expect(((await gone.json()) as { error: { code: string } }).error.code).toBe('not_yours');
    } finally {
      await api.dispose();
      await context.close();
    }
  });

  test('a member suggests a new page: it goes to a curator, is not on the list, and is withdrawn afterwards', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ben');
    const api = await coreFor(playwright, context);
    const title = unique('Weekend rota idea');
    try {
      await page.goto('/team/new');
      await fill(page, title);
      await page.getByRole('button', { name: 'Suggest a new page' }).click();
      await expect(page).toHaveURL(/\/team$/);
      await expect(page.getByRole('status').filter({ hasText: 'Sent to Ana.' })).toHaveText('Sent to Ana. The page shows up in My team when it is approved.');
      await expect(rowOf(page, title)).toHaveCount(0);
      const ids = await mineWith(api, title);
      expect(ids).toHaveLength(1);
      const one = await api.get(`/api/proposals/${ids[0]}`);
      expect((await one.json()).proposal).toMatchObject({ kind: 'new_page', state: 'open', title, source: { text: WORDS.source, date: WORDS.date }, reviewer: { display_name: 'Ana' }, self_approved: false });
      // the note is said once
      await page.reload();
      await expect(page.getByText('Sent to Ana.')).toHaveCount(0);
    } finally {
      await withdraw(api, title);
      await api.dispose();
      await context.close();
    }
  });

  test('a member suggests a new Company page the same way, and takes it back', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ben');
    const api = await coreFor(playwright, context);
    const title = unique('Company idea');
    try {
      await page.goto('/company/new');
      await fill(page, title);
      await page.getByRole('button', { name: 'Suggest a new page' }).click();
      await expect(page).toHaveURL(/\/company$/);
      await expect(page.getByRole('status').filter({ hasText: 'Sent to Ana.' })).toContainText('in Company when it is approved');
      expect(await mineWith(api, title)).toHaveLength(1);
    } finally {
      await withdraw(api, title);
      expect(await mineWith(api, title)).toEqual([]);
      await api.dispose();
      await context.close();
    }
  });
});
