// Suggest a change, the suggestion's own page and Reviews against the REAL core (seeded by scripts/e2e-seed.ts): ana (curator of Atlas, owner of "Refund limits"),
// ben (a member of Atlas, owner of "Weekend cover"). Every test uses words that are unique to the run and takes back what it leaves open (a suggestion is withdrawn in a
// finally); an approved one stays, as a page's history does, in a database the seed resets. Nothing here relies on a count: the numbers on screen are the core's own.
import { type APIRequestContext, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('reviews'), 'NYX_REAL_ROUTES does not list reviews');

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

type PageJson = { id: string; title: string; body: string; version: number; source: { text: string; link: string | null; date: string } | null; review: { by: string } | null; last_change: { version: number; self_approved: boolean; by: { display_name: string } | null } };
type Prop = { id: string; state: string; revision: number; note: string | null; self_approved: boolean; owner_told: boolean; decided_by: { display_name: string } | null; proposer: { display_name: string }; source: { link: string | null }; review_by: string | null; events: { kind: string; note: string | null }[] };
const json = async <T>(res: import('@playwright/test').APIResponse): Promise<T> => {
  expect(res.status(), await res.text()).toBeLessThan(300);
  return (await res.json()) as T;
};
async function pageNamed(api: APIRequestContext, title: string): Promise<PageJson> {
  const me = await json<{ teams: { id: string }[] }>(await api.get('/api/me'));
  const list = await json<{ items: { id: string; title: string }[] }>(await api.get(`/api/places/${me.teams[0]!.id}/pages?q=${encodeURIComponent(title)}&limit=50`));
  const hit = list.items.find((i) => i.title === title);
  if (!hit) throw new Error(`the seed has no page "${title}"`);
  return json<PageJson>(await api.get(`/api/pages/${hit.id}`));
}
const proposalOf = async (api: APIRequestContext, id: string): Promise<Prop> => (await json<{ proposal: Prop }>(await api.get(`/api/proposals/${id}`))).proposal;
async function withdrawIfOpen(api: APIRequestContext, id: string | null): Promise<void> {
  if (!id) return;
  const p = await proposalOf(api, id);
  if (p.state === 'open' || p.state === 'changes_requested') expect((await api.post(`/api/proposals/${id}/withdraw`, { data: {} })).status()).toBe(200);
}

const main = (page: Page) => page.getByRole('main');
const h1 = (page: Page) => page.getByRole('heading', { level: 1 });
const WORDS = { source: 'Depot meeting notes', link: 'https://example.com/depot/notes', date: '2026-12-07', review: '2027-04-01' };

/** The person suggests a line added to the end of a page's words, through the form: returns the suggestion's id. */
async function suggest(page: Page, pageId: string, line: string, why: string, button: string, extra: { link?: boolean } = {}): Promise<string> {
  await page.goto(`/page/${pageId}/suggest`);
  const body = page.getByRole('textbox', { name: 'With your change', exact: true });
  await body.fill(`${await body.inputValue()}\n\n${line}`);
  await page.getByLabel('Why change it?', { exact: true }).fill(why);
  await page.getByLabel('Where does this come from?', { exact: true }).fill(WORDS.source);
  await page.getByLabel('Source date', { exact: true }).fill(WORDS.date);
  if (extra.link) {
    await page.getByLabel('Source link', { exact: true }).fill(WORDS.link);
    await page.getByLabel('Review by', { exact: true }).fill(WORDS.review);
  }
  await page.getByRole('button', { name: button }).click();
  await expect(page).toHaveURL(/\/suggestion\/[0-9a-f-]{36}$/);
  return /\/suggestion\/([0-9a-f-]{36})$/.exec(page.url())![1]!;
}
/** The row of the queue that carries these words, opened. */
async function openRow(page: Page, why: string): Promise<string> {
  await page.goto('/reviews');
  const row = main(page).locator('section.list li').filter({ hasText: why });
  await expect(row).toHaveCount(1);
  await row.getByRole('link', { name: /^Open/ }).click();
  await expect(page).toHaveURL(/\/reviews\/[0-9a-f-]{36}$/);
  return /\/reviews\/([0-9a-f-]{36})$/.exec(page.url())![1]!;
}

test.describe('reviews', () => {
  test('flow 1: ben suggests a change to an Atlas page, ana finds it in Reviews, asks a question, ben answers, ana approves; the page and its history say who did what', async ({ browser, playwright }) => {
    const ben = await signInAs(browser, 'ben');
    const ana = await signInAs(browser, 'ana');
    const benApi = await coreFor(playwright, ben.context);
    const anaApi = await coreFor(playwright, ana.context);
    const why = unique('Refund limit moved');
    const line = unique('Limit note');
    const question = unique('Is that before or after tax?');
    const answer = unique('Before tax.');
    let id: string | null = null;
    try {
      const target = await pageNamed(anaApi, 'Refund limits');
      id = await suggest(ben.page, target.id, line, why, 'Send the suggestion', { link: true });
      await expect(h1(ben.page)).toHaveText('Sent to Ana');
      await expect(main(ben.page)).toContainText(`Why: ${why}`);
      const sent = await proposalOf(benApi, id);
      expect(sent).toMatchObject({ state: 'open', revision: 1, proposer: { display_name: 'Ben' }, source: { link: WORDS.link }, review_by: WORDS.review });
      // ana sees it, as the owner, and asks
      const reviewId = await openRow(ana.page, why);
      expect(reviewId).toBe(id);
      await expect(main(ana.page)).toContainText('You can decide because you own this page.');
      await expect(main(ana.page).locator('ins').first()).toBeVisible();
      await ana.page.getByRole('button', { name: 'Ask a question' }).click();
      await ana.page.getByLabel('Your question').fill(question);
      await ana.page.getByRole('button', { name: 'Send the question' }).click();
      await expect(ana.page.getByRole('heading', { level: 2, name: 'You asked Ben a question' })).toBeVisible();
      expect(await proposalOf(anaApi, id)).toMatchObject({ state: 'changes_requested', note: question });
      // ben sees the question on his own page, and answers
      await ben.page.goto(`/suggestion/${id}`);
      await expect(h1(ben.page)).toHaveText('Ana has a question');
      await expect(main(ben.page)).toContainText(question);
      await ben.page.getByLabel('Your answer', { exact: true }).fill(answer);
      await ben.page.getByRole('button', { name: 'Send my answer' }).click();
      await expect(h1(ben.page)).toHaveText('Sent to Ana');
      expect(await proposalOf(benApi, id)).toMatchObject({ state: 'open', revision: 2 });
      // ana approves what she now reads
      await ana.page.goto(`/reviews/${id}`);
      await ana.page.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(ana.page.getByRole('heading', { level: 2, name: 'You already decided this' })).toBeVisible();
      const done = await proposalOf(anaApi, id);
      expect(done).toMatchObject({ state: 'merged', decided_by: { display_name: 'Ana' }, self_approved: false });
      expect(done.events.map((e) => e.kind)).toEqual(['created', 'asked', 'answered', 'approved']);
      // the page: one more version, with the words, the source and the review day; the history names ben as the one who suggested and ana as the one who approved
      const after = await json<PageJson>(await anaApi.get(`/api/pages/${target.id}`));
      expect(after.version).toBe(target.version + 1);
      expect(after.body).toContain(line);
      expect(after.source).toMatchObject({ text: WORDS.source, link: WORDS.link, date: WORDS.date });
      expect(after.review?.by).toBe(WORDS.review);
      expect(after.last_change).toMatchObject({ version: after.version, self_approved: false, by: { display_name: 'Ana' } });
      // ben's page says it is live
      await ben.page.goto(`/suggestion/${id}`);
      await expect(h1(ben.page)).toHaveText('Ana approved it');
    } finally {
      await withdrawIfOpen(benApi, id);
      for (const x of [benApi, anaApi]) await x.dispose();
      await ben.context.close();
      await ana.context.close();
    }
  });

  test('flow 2: a second suggestion that ana rejects with a reason: the reason is ben\'s to read, and the page did not change', async ({ browser, playwright }) => {
    const ben = await signInAs(browser, 'ben');
    const ana = await signInAs(browser, 'ana');
    const benApi = await coreFor(playwright, ben.context);
    const anaApi = await coreFor(playwright, ana.context);
    const why = unique('Another limit idea');
    const reason = unique('Already on the calendar page.');
    let id: string | null = null;
    try {
      const target = await pageNamed(anaApi, 'Refund limits');
      id = await suggest(ben.page, target.id, unique('Second note'), why, 'Send the suggestion');
      await openRow(ana.page, why);
      await ana.page.getByRole('button', { name: 'Reject', exact: true }).click();
      await expect(ana.page.getByRole('button', { name: 'Reject with this reason' })).toBeDisabled();
      await ana.page.getByLabel('Your reason').fill(reason);
      await ana.page.getByRole('button', { name: 'Reject with this reason' }).click();
      await expect(ana.page.getByRole('heading', { level: 2, name: 'You already decided this' })).toBeVisible();
      await expect(main(ana.page)).toContainText(reason);
      expect(await proposalOf(anaApi, id)).toMatchObject({ state: 'rejected', note: reason, decided_by: { display_name: 'Ana' } });
      const after = await json<PageJson>(await anaApi.get(`/api/pages/${target.id}`));
      expect(after.version).toBe(target.version);
      expect(after.body).not.toContain('Second note');
      await ben.page.goto(`/suggestion/${id}`);
      await expect(h1(ben.page)).toHaveText('Ana rejected it');
      await expect(main(ben.page)).toContainText(reason);
      // a decided one has no decision left to make
      await ana.page.reload();
      await expect(ana.page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    } finally {
      await withdrawIfOpen(benApi, id);
      for (const x of [benApi, anaApi]) await x.dispose();
      await ben.context.close();
      await ana.context.close();
    }
  });

  test('flow 3: an own approval by ana, a curator, on a page ben owns: both names in the history, and ben is told', async ({ browser, playwright }) => {
    const ana = await signInAs(browser, 'ana');
    const anaApi = await coreFor(playwright, ana.context);
    const why = unique('Cover changed');
    const line = unique('Sunday cover');
    let id: string | null = null;
    try {
      const target = await pageNamed(anaApi, 'Weekend cover');
      id = await suggest(ana.page, target.id, line, why, 'Send to Ben');
      await expect(h1(ana.page)).toHaveText('Sent to Ben');
      await expect(main(ana.page)).toContainText("You're a curator, so you can approve it yourself any time.");
      await ana.page.getByRole('button', { name: 'Approve it myself' }).click();
      await expect(h1(ana.page)).toHaveText("You approved your own change; it's in the history");
      await expect(main(ana.page)).toContainText('Ben has been told.');
      const done = await proposalOf(anaApi, id);
      expect(done).toMatchObject({ state: 'merged', self_approved: true, owner_told: true, proposer: { display_name: 'Ana' }, decided_by: { display_name: 'Ana' } });
      const after = await json<PageJson>(await anaApi.get(`/api/pages/${target.id}`));
      expect(after.version).toBe(target.version + 1);
      expect(after.body).toContain(line);
      expect(after.last_change).toMatchObject({ self_approved: true, by: { display_name: 'Ana' } });
      // the review screen says the same, and the page's own history line names her twice
      await ana.page.goto(`/reviews/${id}`);
      await expect(ana.page.getByRole('heading', { level: 2, name: "You approved your own change; it's in the history" })).toBeVisible();
      await ana.page.goto(`/page/${target.id}`);
      await expect(main(ana.page)).toContainText('suggested and approved by you');
    } finally {
      await withdrawIfOpen(anaApi, id);
      await anaApi.dispose();
      await ana.context.close();
    }
  });

  test('"Approve it now" by the owner: live at once, with her name twice, and no one else told', async ({ browser, playwright }) => {
    const ana = await signInAs(browser, 'ana');
    const anaApi = await coreFor(playwright, ana.context);
    let id: string | null = null;
    try {
      const target = await pageNamed(anaApi, 'Refund limits');
      id = await suggest(ana.page, target.id, unique('Owner note'), unique('Owner reason'), 'Approve it now');
      await expect(h1(ana.page)).toHaveText("You approved your own change; it's in the history");
      expect(await proposalOf(anaApi, id)).toMatchObject({ state: 'merged', self_approved: true, owner_told: false });
      expect((await json<PageJson>(await anaApi.get(`/api/pages/${target.id}`))).version).toBe(target.version + 1);
    } finally {
      await withdrawIfOpen(anaApi, id);
      await anaApi.dispose();
      await ana.context.close();
    }
  });

  test('Reviews, as ana: the queue and its filters come from the core; the empty-or-not state is the core\'s, and a member has no decisions to make', async ({ browser }) => {
    const ana = await signInAs(browser, 'ana');
    try {
      await ana.page.goto('/reviews');
      await expect(h1(ana.page)).toHaveText('Reviews');
      await expect(ana.page.getByRole('group', { name: 'Show' }).getByRole('link')).toHaveText([/^For you, \d+$/, /^Yours, \d+$/, 'Decided']);
      await ana.page.getByRole('link', { name: 'Decided' }).click();
      await expect(ana.page).toHaveURL(/show=decided$/);
      await expect(h1(ana.page)).toHaveText('Reviews');
    } finally {
      await ana.context.close();
    }
    const cleo = await signInAs(browser, 'cleo');
    try {
      await cleo.page.goto('/reviews');
      await expect(main(cleo.page)).toContainText('Nothing is waiting on you');
    } finally {
      await cleo.context.close();
    }
  });
});
