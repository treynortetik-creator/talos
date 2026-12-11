// The page slice against the REAL core (seeded by scripts/e2e-seed.ts: ana, ben, cleo; ana has the Mine page "Ana notes").
// RULES, not fixtures: no id is written down (ana's page is found from Mine's recent pages), every value this file writes is unique to the run,
// and every test puts back what it changed (in a finally, through the core's own API), so a failed test leaves the seed as it found it.
// The one thing a test may leave is a page it made itself, and that one is left deleted (30 days, then the nightly purge).
import { type APIRequestContext, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('page'), 'NYX_REAL_ROUTES does not list page');

const base = (): string => process.env.NYX_BASE_URL ?? '';
const origin = (): string => new URL(base()).origin;
const core = (): string => process.env.NYX_CORE_URL ?? '';
type Playwright = PlaywrightWorkerArgs['playwright'];
const NO_PAGE = "There's no page here";
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
let counter = 0;
const unique = (what: string): string => `${what} ${Date.now()}-${++counter}`;

/** What of a page (6.3) these tests read. */
type ApiPage = { id: string; title: string; one_line: string; body: string; version: number; review: { by: string } | null };

/** The dev sign-in, in the browser, as the contract says: GET /auth/dev?user=<handle>&return_to=/ . */
async function signInAs(browser: Browser, handle: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: base() });
  const page = await context.newPage();
  await page.goto(`/auth/dev?user=${handle}&return_to=/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await page.waitForLoadState('networkidle');
  return { context, page };
}

/**
 * The one way these tests call the core's API. The edge does not route /api (a call to NYX_BASE_URL/api falls through to the web server), so a call goes
 * to NYX_CORE_URL, with the person's session cookie read from their signed-in context and the Origin the core checks (the edge's address).
 * One per person; every one made is disposed after the test.
 */
const opened: APIRequestContext[] = [];
async function coreFor(playwright: Playwright, context: BrowserContext): Promise<APIRequestContext> {
  const cookie = (await context.cookies(base())).find((c) => c.name === cookieName(base()));
  if (!cookie) throw new Error('the signed-in context has no session cookie');
  const api = await playwright.request.newContext({ baseURL: core(), extraHTTPHeaders: { Origin: origin(), Cookie: `${cookie.name}=${cookie.value}` } });
  opened.push(api);
  return api;
}
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((a) => a.dispose()));
});

/** ana's "Ana notes": the link in Mine's recent pages (the page is on Mine, the id is read from its address, never written down). */
const notesLink = (page: Page) => page.locator('#rec-h ~ ul').getByRole('link', { name: 'Ana notes' }).first();
async function notesId(page: Page): Promise<string> {
  await page.goto('/');
  const href = (await notesLink(page).getAttribute('href')) ?? '';
  const m = /^\/page\/([0-9a-f-]{36})$/.exec(href);
  if (!m) throw new Error(`Mine's recent pages have no "Ana notes" link (got "${href}"): is the seed loaded?`);
  return m[1]!;
}

const apiPage = async (api: APIRequestContext, id: string): Promise<ApiPage> => {
  const r = await api.get(`/api/pages/${id}`);
  expect(r.status(), `GET /api/pages/${id}`).toBe(200);
  return (await r.json()) as ApiPage;
};

/** Puts a page's fields back to what they were, through the core (PUT sends only what differs). Writes nothing when nothing differs. */
async function putBack(api: APIRequestContext, id: string, was: ApiPage): Promise<void> {
  const now = await apiPage(api, id);
  const body: Record<string, unknown> = { base_version: now.version };
  if (now.title !== was.title) body.title = was.title;
  if (now.one_line !== was.one_line) body.one_line = was.one_line;
  if (now.body !== was.body) body.body = was.body;
  if ((now.review?.by ?? null) !== (was.review?.by ?? null)) body.review_by = was.review?.by ?? null;
  if (Object.keys(body).length === 1) return;
  const r = await api.put(`/api/pages/${id}`, { data: body });
  expect(r.status(), 'putting the page back').toBe(200);
}

/** The editor with its script running (a field filled before that would be overwritten when a draft is read back). */
async function openEditor(page: Page, id: string): Promise<void> {
  await page.goto(`/page/${id}/edit`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit this page');
  await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
}
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true });
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true }).click();
const oneLine = (page: Page) => page.locator('article.page p.line');
const draftKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));
const pageUrl = (id: string): RegExp => new RegExp(`/page/${id}$`);

/** "Jun 15, 2931" as the page draws it (non-breaking spaces and all). */
const dayWords = (day: string): RegExp => {
  const [y, m, d] = day.split('-').map(Number);
  return new RegExp(`${MONTHS[m! - 1]}\\s+${d},\\s+${y}`);
};

test.describe('page', () => {
  test('an unknown page id is the "no page here" words, with a 404, inside the shell', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      const res = (await page.goto('/page/00000000-0000-4000-8000-0000000000ff'))!;
      expect(res.status()).toBe(404);
      await expect(page.getByRole('main')).toHaveText(NO_PAGE);
    } finally {
      await context.close();
    }
  });

  test('ana opens "Ana notes" from Mine: the Mine words, the facts, Edit this page', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      await notesLink(page).click();
      await expect(page).toHaveURL(/\/page\/[0-9a-f-]{36}$/);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ana notes');
      await expect(page.getByRole('main')).toContainText('Mine, only you can see this');
      await expect(page.locator('dl.facts')).toContainText('Checked');
      await expect(page.getByRole('heading', { name: 'History' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Edit this page' })).toHaveAttribute('href', /\/page\/[0-9a-f-]{36}\/edit$/);
    } finally {
      await context.close();
    }
  });

  test('edit and save: the new line, the Saved note, still there after a reload; then put back through the editor', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    try {
      const id = await notesId(page);
      const was = await apiPage(api, id);
      try {
        const line = unique('One line from the real test');
        await openEditor(page, id);
        await field(page, 'One line').fill(line);
        await expect(page.getByRole('main')).toContainText('Not saved yet. Your draft is kept on this device as you type.');
        await save(page);
        await expect(page).toHaveURL(pageUrl(id));
        await expect(page.getByRole('status').filter({ hasText: /^Saved at / })).toBeVisible();
        await expect(oneLine(page)).toHaveText(line);
        await page.reload();
        await expect(oneLine(page)).toHaveText(line);
        expect((await apiPage(api, id)).one_line).toBe(line);
        // and back, the same way a person would
        await openEditor(page, id);
        await field(page, 'One line').fill(was.one_line);
        await save(page);
        await expect(page).toHaveURL(pageUrl(id));
        await expect(oneLine(page)).toHaveText(was.one_line);
      } finally {
        await putBack(api, id, was);
      }
    } finally {
      await context.close();
    }
  });

  test('conflict: a second editor that saves late gets the three choices; "Keep the saved one" asks first, then shows the first one\'s page', async ({ browser, playwright }) => {
    const first = await signInAs(browser, 'ana');
    const second = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, first.context);
    try {
      const id = await notesId(first.page);
      const was = await apiPage(api, id);
      try {
        const mine = unique('First editor');
        const late = unique('Second editor');
        await openEditor(first.page, id);
        await openEditor(second.page, id); // both start from the same version
        await field(first.page, 'One line').fill(mine);
        await save(first.page);
        await expect(first.page).toHaveURL(pageUrl(id));
        await expect(oneLine(first.page)).toHaveText(mine);

        await field(second.page, 'One line').fill(late);
        await save(second.page);
        await expect(second.page.getByRole('heading', { level: 1 })).toHaveText('Someone else changed this page');
        for (const b of ['Put both in the page', 'Keep what I wrote', 'Keep the saved one']) await expect(second.page.getByRole('button', { name: b })).toBeVisible();
        expect((await apiPage(api, id)).one_line, 'nothing was written by the late save').toBe(mine);

        await second.page.getByRole('button', { name: 'Keep the saved one' }).click();
        await expect(second.page.getByRole('heading', { name: 'Discard your changes?' })).toBeVisible();
        expect((await apiPage(api, id)).one_line, 'asking is not discarding, and writes nothing').toBe(mine);
        await second.page.getByRole('button', { name: 'Discard changes' }).last().click();
        await expect(second.page).toHaveURL(pageUrl(id));
        await expect(oneLine(second.page)).toHaveText(mine); // the page as the first one saved it
        expect(await draftKeys(second.page)).toEqual([]);
      } finally {
        await putBack(api, id, was);
      }
      expect((await apiPage(api, id)).one_line).toBe(was.one_line);
    } finally {
      await first.context.close();
      await second.context.close();
    }
  });

  test('review by: a date is saved and shown; clearing it removes the fact, and the core says null', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    try {
      const id = await notesId(page);
      const was = await apiPage(api, id);
      try {
        // a day far from the seed's, different on each run: 2900 to 2989
        const day = `${2900 + (Date.now() % 90)}-06-15`;
        await openEditor(page, id);
        await field(page, 'Review by').fill(day);
        await save(page);
        await expect(page).toHaveURL(pageUrl(id));
        await expect(page.locator('dl.facts')).toContainText('Review by');
        await expect(page.locator('dl.facts')).toContainText(dayWords(day));
        expect((await apiPage(api, id)).review?.by).toBe(day);

        await openEditor(page, id);
        await expect(field(page, 'Review by')).toHaveValue(day);
        await field(page, 'Review by').fill('');
        await save(page);
        await expect(page).toHaveURL(pageUrl(id));
        await expect(page.locator('dl.facts')).not.toContainText('Review by');
        await page.reload();
        await expect(page.locator('dl.facts')).not.toContainText('Review by');
        expect((await apiPage(api, id)).review, 'review_by null clears the date').toBeNull();
      } finally {
        await putBack(api, id, was);
      }
    } finally {
      await context.close();
    }
  });

  // Page links in a page's text (the `page` group: it is the page's own text). The server says which links open, for each reader; the browser never looks a title up.
  test('ana reads "Refund letters": [[Refund policy|the policy]] is a link, with the words after the bar, to the Company page', async ({ browser }) => {
    const { context, page } = await signInAs(browser, 'ana');
    try {
      await page.goto('/search?q=letters');
      await page.getByRole('main').getByRole('link', { name: 'Refund letters', exact: true }).first().click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund letters');
      const link = page.locator('.rich').getByRole('link', { name: 'the policy', exact: true });
      await expect(link).toHaveAttribute('href', /^\/page\/[0-9a-f-]{36}$/);
      await link.click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Refund policy');
      await expect(page.getByRole('main')).toContainText('Company');
    } finally {
      await context.close();
    }
  });

  test('cleo\'s own page links to a Company page she can read and an Atlas page she cannot: the first is a link, the second the same words, plain', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'cleo');
    const api = await coreFor(playwright, context);
    let id = '';
    try {
      const created = await api.post('/api/pages', { data: { title: unique('Links for cleo'), one_line: 'Made by a test, deleted by it.', body: 'Read [[Refund policy|the policy]] and [[Weekend cover]].\n' } });
      expect(created.status(), 'POST /api/pages').toBe(201);
      id = ((await created.json()) as { page: { id: string } }).page.id;
      await page.goto(`/page/${id}`);
      const text = page.locator('.rich > p').first();
      await expect(text).toContainText('Read the policy and Weekend cover.');
      await expect(text.getByRole('link')).toHaveCount(1);
      await expect(text.getByRole('link', { name: 'the policy', exact: true })).toHaveAttribute('href', /^\/page\/[0-9a-f-]{36}$/);
      await expect(text.getByText('Weekend cover')).toBeVisible();
    } finally {
      if (id) expect((await api.delete(`/api/pages/${id}?base_version=1`)).status(), 'deleting the page the test made').toBe(200);
      await api.dispose();
      await context.close();
    }
  });

  test('delete and restore: Mine says so, the address is "no page here", Bring it back in the UI makes the page current again', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    let id = '';
    try {
      // a page of its own to delete (the web has no way to start one yet: the core's API does)
      const title = unique('Throwaway from the real test');
      const created = await api.post('/api/pages', { data: { title, one_line: 'Made by a test, deleted by it.', body: 'Nothing to keep here.\n' } });
      expect(created.status(), 'POST /api/pages').toBe(201);
      id = ((await created.json()) as { page: { id: string } }).page.id;

      await page.goto(`/page/${id}`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      await page.getByRole('button', { name: 'Delete this page' }).click();
      await expect(page.getByRole('heading', { name: 'Delete this page?' })).toBeVisible();
      await page.getByRole('button', { name: 'Delete this page' }).last().click();
      await expect(page).toHaveURL(`${origin()}/`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
      await expect(page.getByRole('status').filter({ hasText: 'Deleted, 30 days then gone.' })).toBeVisible();
      await expect(page.locator('#rec-h ~ ul').getByRole('link', { name: title })).toHaveCount(0);

      // the address says "no page here" (read in a second tab: the note and its button belong to this one, and are one-time)
      const other = await context.newPage();
      const gone = (await other.goto(`/page/${id}`))!;
      expect(gone.status()).toBe(404);
      await expect(other.getByRole('main')).toHaveText(NO_PAGE);
      await other.close();

      // Bring it back, in the UI: the page comes back with a note, and the core reads it as current again (a new version, the same words)
      await page.getByRole('button', { name: 'Bring it back' }).click();
      await expect(page).toHaveURL(`${origin()}/page/${id}`);
      await expect(page.getByRole('status').filter({ hasText: 'Back in Mine.' })).toBeVisible();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
      const current = await apiPage(api, id);
      expect(current.title).toBe(title);
      expect(current.body).toBe('Nothing to keep here.\n');
      expect(current.version).toBeGreaterThan(1);
    } finally {
      // leave nothing live: the throwaway ends deleted (a page already deleted answers 404 to the read, and there is nothing to do)
      if (id) {
        const r = await api.get(`/api/pages/${id}`);
        if (r.status() === 200) {
          const v = ((await r.json()) as ApiPage).version;
          await api.delete(`/api/pages/${id}?base_version=${v}`);
        }
      }
      await context.close();
    }
  });

  test('ben opening ana\'s Mine page gets "no page here" with a 404 (never a refusal), and no editor', async ({ browser, playwright }) => {
    const ana = await signInAs(browser, 'ana');
    const ben = await signInAs(browser, 'ben');
    const benApi = await coreFor(playwright, ben.context);
    try {
      const id = await notesId(ana.page);
      const view = (await ben.page.goto(`/page/${id}`))!;
      expect(view.status()).toBe(404);
      await expect(ben.page.getByRole('main')).toHaveText(NO_PAGE);
      const edit = (await ben.page.goto(`/page/${id}/edit`))!;
      expect(edit.status()).toBe(404);
      await expect(ben.page.getByRole('main')).toHaveText(NO_PAGE);
      await expect(ben.page.locator('form#edit')).toHaveCount(0);
      expect((await benApi.get(`/api/pages/${id}`)).status()).toBe(404);
    } finally {
      await ana.context.close();
      await ben.context.close();
    }
  });

  test('the draft: words typed and not saved are back after a reload; Discard asks, then the draft is gone and the page is as it was', async ({ browser, playwright }) => {
    const { context, page } = await signInAs(browser, 'ana');
    const api = await coreFor(playwright, context);
    try {
      const id = await notesId(page);
      const was = await apiPage(api, id);
      try {
        const typed = unique('Typed and not saved');
        await openEditor(page, id);
        await field(page, 'One line').fill(typed);
        await expect(page.getByRole('main')).toContainText('Not saved yet. Your draft is kept on this device as you type.');
        expect(await draftKeys(page)).toHaveLength(1);
        await page.reload();
        await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
        await expect(field(page, 'One line')).toHaveValue(typed);
        await expect(page.getByRole('main')).toContainText('Not saved yet. Your draft is kept on this device as you type.');
        expect((await apiPage(api, id)).one_line, 'a draft is on this device only').toBe(was.one_line);

        await page.getByRole('button', { name: 'Discard changes' }).click();
        await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeVisible();
        await page.getByRole('button', { name: 'Discard changes' }).last().click();
        await expect(page).toHaveURL(pageUrl(id));
        await expect(oneLine(page)).toHaveText(was.one_line);
        expect(await draftKeys(page)).toEqual([]);
        await openEditor(page, id);
        await expect(field(page, 'One line')).toHaveValue(was.one_line);
      } finally {
        await putBack(api, id, was); // (nothing to put back unless a step above went wrong)
      }
    } finally {
      await context.close();
    }
  });
});
