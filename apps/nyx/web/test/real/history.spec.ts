// History against the REAL core. NEEDS the core's History routes (contract v2: GET /api/pages/:id/versions, GET /api/pages/:id/versions/:n?compare=m,
// POST /api/pages/:id/versions/:n/bring-back for a Mine page and for an owner or curator of a shared one, and `brought_back_from` on a proposal) AND NYX_HISTORY=on on
// the web app (set it in the environment this config is started from: playwright.real.config.ts passes it on). Until the core has them this group fails, by design:
// it is the check that they came as the web app was given them.
// RULES, not fixtures: no id and no date is written down, every value this file writes is unique to the run, the shared page is one this run makes (ana is a curator of
// Atlas: her create is approved at once, with a title of its own to the run), and every page of Mine this file makes is deleted again, in afterEach, through the core's
// own API. A shared page is left where it is: the core's delete is Mine-only (403 not_yours for a team page), and the test box starts each run on a fresh database.
import { type APIRequestContext, type APIResponse, type Browser, type BrowserContext, type Page, type PlaywrightWorkerArgs, expect, test } from '@playwright/test';
import { cookieName, isListed } from './env.ts';

test.skip(!isListed('history'), 'NYX_REAL_ROUTES does not list history');

const base = (): string => process.env.NYX_BASE_URL ?? '';
const origin = (): string => new URL(base()).origin;
const core = (): string => process.env.NYX_CORE_URL ?? '';
type Playwright = PlaywrightWorkerArgs['playwright'];
let counter = 0;
const unique = (what: string): string => `${what} ${Date.now()}-${++counter}`;
const NO_PAGE = "There's no page here";
/** Today, for the one thing a proposal needs a day for (the day of its source): from the clock, never written down. */
const today = (): string => new Date().toISOString().slice(0, 10);

async function signInAs(browser: Browser, handle: string): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: base() });
  const page = await context.newPage();
  await page.goto(`/auth/dev?user=${handle}&return_to=/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await page.waitForLoadState('networkidle');
  return { context, page };
}

/** A call to the core's API, as the person: the session cookie from their context and the Origin the core checks (the edge does not route /api). */
const opened: APIRequestContext[] = [];
async function coreFor(playwright: Playwright, context: BrowserContext): Promise<APIRequestContext> {
  const cookie = (await context.cookies(base())).find((c) => c.name === cookieName(base()));
  if (!cookie) throw new Error('the signed-in context has no session cookie');
  const api = await playwright.request.newContext({ baseURL: core(), extraHTTPHeaders: { Origin: origin(), Cookie: `${cookie.name}=${cookie.value}` } });
  opened.push(api);
  return api;
}

type Person = { id: string; display_name: string; is_me: boolean };
type Ref = { version: number; at: string } | null;
type Row = {
  version: number | null; at: string; by: Person | null; kind: string; via: string | null; summary: string;
  what_changed: { fields: string[]; added_lines: number; removed_lines: number } | null; suggested_by: Person | null; approved_by: Person | null; self_approved: boolean; brought_back_from: Ref;
};
type VersionList = { current_version: number; total: number; items: Row[]; next_cursor: string | null };
type ApiPage = { id: string; title: string; body: string; version: number; review: { by: string } | null; source: { text: string; link: string | null; date: string | null } | null };
type Prop = { id: string; revision: number };

const json = async <T>(res: APIResponse): Promise<T> => {
  expect(res.status(), await res.text()).toBeLessThan(300);
  return (await res.json()) as T;
};

/** Every page of Mine this run makes: deleted again after the test, whatever the test did. */
const made: { api: APIRequestContext; id: string }[] = [];
test.afterEach(async () => {
  const errors: string[] = [];
  for (const { api, id } of made.splice(0)) {
    const r = await api.get(`/api/pages/${id}`);
    if (r.status() === 404) continue; // (the test deleted it itself)
    const page = (await r.json()) as ApiPage;
    const d = await api.delete(`/api/pages/${id}?base_version=${page.version}`);
    if (d.status() >= 300) errors.push(`${id}: ${d.status()}`);
  }
  await Promise.all(opened.splice(0).map((a) => a.dispose()));
  expect(errors, 'pages of Mine this run made that could not be deleted').toEqual([]);
});

/** A page of mine with three versions: the first words, and two changes. */
async function mineWithThree(api: APIRequestContext, first: string, second: string, third: string): Promise<string> {
  const page = await json<{ page: ApiPage }>(await api.post('/api/pages', { data: { title: first, one_line: first, body: `${first}\n` } }));
  const id = page.page.id;
  made.push({ api, id });
  const two = await json<{ page: ApiPage }>(await api.put(`/api/pages/${id}`, { data: { base_version: page.page.version, body: `${first}\n${second}\n` } }));
  await json(await api.put(`/api/pages/${id}`, { data: { base_version: two.page.version, body: `${first}\n${second}\n${third}\n` } }));
  return id;
}
const list = async (api: APIRequestContext, id: string, q = ''): Promise<VersionList> => json<VersionList>(await api.get(`/api/pages/${id}/versions${q}`));
const rows = (page: Page) => page.getByRole('main').locator('ul.rows-list > li');
const versionsOf = (l: VersionList): number[] => l.items.map((r) => r.version).filter((v): v is number => v !== null);

/** A shared page of this run's, in ana's team, made by ana (approved at once), and its id. */
async function sharedPage(playwright: Playwright, ana: BrowserContext, words: string): Promise<{ api: APIRequestContext; id: string; team: string }> {
  const api = await coreFor(playwright, ana);
  // the team she is a curator of (not just the first she is in)
  const me = await json<{ teams: { id: string; role: string }[] }>(await api.get('/api/me'));
  const team = me.teams.find((t) => t.role === 'curator')?.id;
  if (!team) throw new Error('ana is a curator of no team: is the seed loaded?');
  const made1 = await json<{ merged: { page_id: string } }>(await api.post('/api/proposals', {
    data: { new_page: { place: 'team', team_id: team }, changes: { title: words, one_line: words, body: `${words}\n` }, reason: 'History run', source: { text: 'History run notes', date: today() }, approve_now: true },
  }));
  return { api, id: made1.merged.page_id, team };
}
/** One more version of a shared page, by ana, approved at once. */
async function anaChanges(api: APIRequestContext, id: string, line: string): Promise<void> {
  const page = await json<ApiPage>(await api.get(`/api/pages/${id}`));
  await json(await api.post('/api/proposals', { data: { page_id: id, base_version: page.version, changes: { body: `${page.body}\n${line}\n` }, reason: 'History run', source: { text: 'History run notes', date: today() }, approve_now: true } }));
}

test('the list: newest first, each row with its kind, via and summary, the total, and the parts of a long list by the cursor', async ({ browser, playwright }) => {
  const { context } = await signInAs(browser, 'ana');
  const api = await coreFor(playwright, context);
  const id = await mineWithThree(api, unique('History list first'), unique('History list second'), unique('History list third'));
  const all = await list(api, id);
  expect(all.current_version).toBe(versionsOf(all)[0]);
  expect(all.total).toBeGreaterThanOrEqual(3);
  expect(all.items.length).toBeLessThanOrEqual(all.total);
  for (const r of all.items) {
    expect(typeof r.summary, 'summary').toBe('string');
    expect(r.summary.length).toBeGreaterThan(0);
    expect(['create', 'edit', 'check', 'bring_back', 'merge', 'restore', 'import']).toContain(r.kind);
    // `via` and `by` can each be null on an old row (the keys are always there)
    expect(r).toHaveProperty('via');
    expect(r).toHaveProperty('by');
    if (r.via !== null) expect(['web', 'claude', 'brief', 'proposal', 'import']).toContain(r.via);
    // a check has no version, and carries the fields of a version as null (self_approved false): present, never left out; a version has them filled in
    if (r.kind === 'check') {
      expect(r.version).toBeNull();
      expect(r).toMatchObject({ what_changed: null, suggested_by: null, approved_by: null, self_approved: false, brought_back_from: null });
    } else {
      expect(r.what_changed).not.toBeNull();
      expect(typeof r.self_approved).toBe('boolean');
    }
  }
  expect(all.items.at(-1)).toMatchObject({ version: 1, kind: 'create' });
  // parts: two at a time, with none missing and none twice, and a bad cursor is 400
  const seen: Row[] = [];
  let cursor: string | null = null;
  do {
    const part: VersionList = await list(api, id, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
    expect(part.items.length).toBeLessThanOrEqual(2);
    expect(part.total).toBe(all.total);
    seen.push(...part.items);
    cursor = part.next_cursor;
  } while (cursor);
  expect(seen).toHaveLength(all.total);
  expect(versionsOf({ ...all, items: seen })).toEqual(versionsOf(all));
  expect((await api.get(`/api/pages/${id}/versions?limit=2&cursor=nope`)).status()).toBe(400);
  await context.close();
});

test('one version, and the change against another: ?compare=m (the page now when it is left out)', async ({ browser, playwright }) => {
  const { context } = await signInAs(browser, 'ana');
  const api = await coreFor(playwright, context);
  const first = unique('History compare first');
  const second = unique('History compare second');
  const third = unique('History compare third');
  const id = await mineWithThree(api, first, second, third);
  const l = await list(api, id);
  const [newest, mid, oldest] = [l.current_version, l.current_version - 1, 1];
  const one = await json<{ version: { version: number; body: string; title: string; aliases: string[] }; diff: { fields: unknown[]; body: { text: string } } }>(await api.get(`/api/pages/${id}/versions/${oldest}`));
  expect(one.version).toMatchObject({ version: oldest, title: first });
  expect(one.version.body).toBe(`${first}\n`);
  expect(one.diff.body.text).toContain(third); // (against the page now)
  const near = await json<typeof one>(await api.get(`/api/pages/${id}/versions/${oldest}?compare=${mid}`));
  expect(near.diff.body.text).toContain(second);
  expect(near.diff.body.text).not.toContain(third);
  const same = await json<typeof one>(await api.get(`/api/pages/${id}/versions/${newest}`));
  expect(same.diff.body.text).toBe('');
  expect((await api.get(`/api/pages/${id}/versions/${newest + 5}`)).status()).toBe(404);
  expect((await api.get(`/api/pages/${id}/versions/${oldest}?compare=${newest + 5}`)).status()).toBe(404);
  await context.close();
});

test('the screen is the core\'s list; a version chosen shows its change; Bring this version back on a page of mine, twice in a row, and each new row says what it brought back', async ({ browser, playwright }) => {
  const { context, page } = await signInAs(browser, 'ana');
  const api = await coreFor(playwright, context);
  const first = unique('History bring first');
  const second = unique('History bring second');
  const third = unique('History bring third');
  const id = await mineWithThree(api, first, second, third);
  const before = await list(api, id);
  await page.goto(`/page/${id}/history`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('History');
  await expect(rows(page)).toHaveCount(before.items.length);
  await expect(rows(page).first()).toContainText('The page now');
  await page.goto(`/page/${id}/history?v=1`);
  await expect(page.getByRole('heading', { level: 2, name: /next to the page now$/ })).toBeVisible();
  await expect(page.getByRole('main').locator('ins', { hasText: third })).toBeVisible();
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await page.getByRole('button', { name: 'Yes, bring it back' }).click();
  await expect(page.getByRole('status', { name: /^The version from .* is back$/ })).toBeVisible();
  const after = await list(api, id);
  expect(after.current_version).toBe(before.current_version + 1);
  expect(after.items[0]).toMatchObject({ kind: 'bring_back', summary: 'Brought back version 1', brought_back_from: { version: 1 } });
  expect((await json<ApiPage>(await api.get(`/api/pages/${id}`))).body).toBe(`${first}\n`);
  // and again, with no reload: the second question is not left busy
  await rows(page).locator('a.row').nth(1).click();
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(page.getByRole('button', { name: 'Yes, bring it back' })).toBeEnabled();
  await page.getByRole('button', { name: 'Yes, bring it back' }).click();
  await expect(page.getByRole('status', { name: /^The version from .* is back$/ })).toBeVisible();
  expect((await list(api, id)).current_version).toBe(before.current_version + 2);
  await expect(rows(page).first()).toContainText('You brought back the');
  await context.close();
});

test('a bring back against a version that is not the page now is the core\'s 409, and nothing is brought back', async ({ browser, playwright }) => {
  const { context, page } = await signInAs(browser, 'ana');
  const api = await coreFor(playwright, context);
  const id = await mineWithThree(api, unique('History conflict first'), unique('History conflict second'), unique('History conflict third'));
  const seen = await json<ApiPage>(await api.get(`/api/pages/${id}`));
  const r = await api.post(`/api/pages/${id}/versions/1/bring-back`, { data: { base_version: seen.version - 1 } });
  expect(r.status()).toBe(409);
  expect(((await r.json()) as { error: { code: string } }).error.code).toBe('version_conflict');
  expect((await json<ApiPage>(await api.get(`/api/pages/${id}`))).version).toBe(seen.version);
  // through the screen: the page moves after the question was asked
  await page.goto(`/page/${id}/history?v=1`);
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  // (the question is on the screen, drawn against the version shown, before the page moves: the page moving earlier would be the question asked of the newer page)
  await expect(page.getByRole('form', { name: /^Bring back the .* version\?$/ })).toBeVisible();
  await json(await api.put(`/api/pages/${id}`, { data: { base_version: seen.version, body: `${seen.body}Someone else.\n` } }));
  await page.getByRole('button', { name: 'Yes, bring it back' }).click();
  await expect(page.getByRole('region', { name: 'Someone else changed this page' })).toBeVisible();
  expect((await json<ApiPage>(await api.get(`/api/pages/${id}`))).body).toContain('Someone else.');
  await context.close();
});

test('a shared page: a merged member suggestion has by == approved_by and suggested_by the proposer; a member\'s bring back is 403 not_yours; a curator brings one back (self-approved, kind bring_back)', async ({ browser, playwright }) => {
  const ana = await signInAs(browser, 'ana');
  const ben = await signInAs(browser, 'ben');
  const shared = await sharedPage(playwright, ana.context, unique('History shared'));
  const apiAna = shared.api;
  const apiBen = await coreFor(playwright, ben.context);
  await anaChanges(apiAna, shared.id, unique('History shared line'));
  // ben suggests, ana approves
  const page2 = await json<ApiPage>(await apiAna.get(`/api/pages/${shared.id}`));
  const line = unique('History shared suggested line');
  const made1 = await json<{ proposal: Prop }>(await apiBen.post('/api/proposals', {
    data: { page_id: shared.id, base_version: page2.version, changes: { body: `${page2.body}\n${line}\n` }, reason: 'History run', source: { text: 'History run notes', date: today() } },
  }));
  await json(await apiAna.post(`/api/proposals/${made1.proposal.id}/decide`, { data: { decision: 'approve', revision: made1.proposal.revision } }));
  const l = await list(apiAna, shared.id);
  expect(l.items[0]).toMatchObject({ version: page2.version + 1, kind: 'merge', via: 'proposal', self_approved: false, suggested_by: { display_name: 'Ben', is_me: false }, approved_by: { display_name: 'Ana', is_me: true }, by: { display_name: 'Ana' } });
  expect(l.items[0]!.by!.id).toBe(l.items[0]!.approved_by!.id);
  expect(l.items[0]!.suggested_by!.id).not.toBe(l.items[0]!.approved_by!.id);
  // a member may not
  const denied = await apiBen.post(`/api/pages/${shared.id}/versions/1/bring-back`, { data: { base_version: l.current_version } });
  expect(denied.status()).toBe(403);
  expect(((await denied.json()) as { error: { code: string } }).error.code).toBe('not_yours');
  await ben.page.goto(`/page/${shared.id}/history?v=1`);
  await expect(ben.page.getByRole('link', { name: 'Suggest bringing this back' })).toHaveAttribute('href', `/page/${shared.id}/suggest?from=1`);
  await expect(ben.page.getByRole('link', { name: 'Bring this version back' })).toHaveCount(0);
  await ben.page.getByRole('link', { name: 'Suggest bringing this back' }).click();
  await expect(ben.page.getByLabel('Why change it?', { exact: true })).toHaveValue(/^Bring back the .* \d{4} version$/);
  // the curator, through the screen: the same route as a page of mine
  await ana.page.goto(`/page/${shared.id}/history?v=1`);
  await expect(ana.page.getByRole('main')).toContainText(/You're the curator|You own this page/);
  await ana.page.getByRole('link', { name: 'Bring this version back' }).click();
  await ana.page.getByRole('button', { name: 'Yes, bring it back' }).click();
  await expect(ana.page.getByRole('status', { name: /^The version from .* is back$/ })).toBeVisible();
  const after = await list(apiAna, shared.id);
  expect(after.items[0]).toMatchObject({ kind: 'bring_back', self_approved: true, brought_back_from: { version: 1 }, suggested_by: { display_name: 'Ana' }, approved_by: { display_name: 'Ana' }, by: { display_name: 'Ana', is_me: true } });
  const now = await json<ApiPage>(await apiAna.get(`/api/pages/${shared.id}`));
  expect(now.version).toBe(l.current_version + 1);
  await ben.context.close();
  await ana.context.close();
});

test('a page that is deleted, a page that is not there, and an id that is not a page\'s: 404 from the core, and "not found" in the shell', async ({ browser, playwright }) => {
  const { context, page } = await signInAs(browser, 'ana');
  const api = await coreFor(playwright, context);
  const id = await mineWithThree(api, unique('History gone first'), unique('History gone second'), unique('History gone third'));
  const seen = await json<ApiPage>(await api.get(`/api/pages/${id}`));
  await json(await api.delete(`/api/pages/${id}?base_version=${seen.version}`));
  for (const gone of [id, '00000000-0000-4000-8000-000000000009', '00000000-0000-4000-9000-000000000001']) {
    expect((await api.get(`/api/pages/${gone}/versions`)).status(), gone).toBe(404);
    expect((await api.get(`/api/pages/${gone}/versions/1`)).status(), gone).toBe(404);
    expect((await api.post(`/api/pages/${gone}/versions/1/bring-back`, { data: { base_version: 1 } })).status(), gone).toBe(404);
    const res = await page.goto(`/page/${gone}/history`);
    expect(res!.status(), gone).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(NO_PAGE);
  }
  await context.close();
});

test('bring back, refused: version/bad_format for the current version, version/not_allowed for the same words, 403 not_yours for a member, 409 version_conflict, and 404 before the body for a page the caller cannot read', async ({ browser, playwright }) => {
  const ana = await signInAs(browser, 'ana');
  const ben = await signInAs(browser, 'ben');
  const api = await coreFor(playwright, ana.context);
  const id = await mineWithThree(api, unique('History refuse first'), unique('History refuse second'), unique('History refuse third'));
  const l = await list(api, id);
  const fields = async (r: APIResponse): Promise<string[]> => ((await r.json()) as { error: { fields?: { field: string; code: string }[] } }).error.fields?.map((f) => `${f.field}/${f.code}`) ?? [];
  // n is the current version: 422 version/bad_format (the screen never offers it)
  const current = await api.post(`/api/pages/${id}/versions/${l.current_version}/bring-back`, { data: { base_version: l.current_version } });
  expect(current.status()).toBe(422);
  expect(await fields(current)).toEqual(['version/bad_format']);
  // a version that says what the page says now: bring one back, then ask for the one it brought back
  const back = await json<{ page: ApiPage }>(await api.post(`/api/pages/${id}/versions/1/bring-back`, { data: { base_version: l.current_version } }));
  const same = await api.post(`/api/pages/${id}/versions/1/bring-back`, { data: { base_version: back.page.version } });
  expect(same.status()).toBe(422);
  expect(await fields(same)).toEqual(['version/not_allowed']);
  // the page moved: 409 version_conflict
  const moved = await api.post(`/api/pages/${id}/versions/2/bring-back`, { data: { base_version: l.current_version } });
  expect(moved.status()).toBe(409);
  expect(((await moved.json()) as { error: { code: string } }).error.code).toBe('version_conflict');
  // a page that is Ana's own and Ben cannot read: 404, whatever a well-formed body says (checked before it)
  const apiBen = await coreFor(playwright, ben.context);
  for (const data of [{ base_version: 1 }, { nope: 1 }, {}]) expect((await apiBen.post(`/api/pages/${id}/versions/1/bring-back`, { data })).status()).toBe(404);
  // (a body that is not JSON is the core's body reader's 400, before any route runs: the 404 rule is for a body that is well formed)
  expect((await apiBen.post(`/api/pages/${id}/versions/1/bring-back`, { headers: { 'content-type': 'application/json' }, data: 'not json' })).status()).toBe(400);
  // a member of a shared page: 403 not_yours
  const shared = await sharedPage(playwright, ana.context, unique('History refuse shared'));
  await anaChanges(shared.api, shared.id, unique('History refuse line'));
  const now = await list(shared.api, shared.id);
  const notYours = await apiBen.post(`/api/pages/${shared.id}/versions/1/bring-back`, { data: { base_version: now.current_version } });
  expect(notYours.status()).toBe(403);
  expect(((await notYours.json()) as { error: { code: string } }).error.code).toBe('not_yours');
  await ben.context.close();
  await ana.context.close();
});

test('bring back puts the version\'s review day back (a day that has passed becomes today + 180 days, which the API cannot be made to hold here)', async ({ browser, playwright }) => {
  // The owner is told when a curator brings a version back on a page they own: no agreed route reads notifications, so it is not asserted here; the mock records it.
  const { context } = await signInAs(browser, 'ana');
  const api = await coreFor(playwright, context);
  const id = await mineWithThree(api, unique('History review first'), unique('History review second'), unique('History review third'));
  // (a save that changes only the review day, or only dates, makes no new version: each of these changes the one line too)
  const s0 = await json<ApiPage>(await api.get(`/api/pages/${id}`));
  const future = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10);
  await json(await api.put(`/api/pages/${id}`, { data: { base_version: s0.version, one_line: unique('History review line'), review_by: future } }));
  const withReview = await list(api, id);
  expect(withReview.current_version).toBe(s0.version + 1);
  await json(await api.put(`/api/pages/${id}`, { data: { base_version: withReview.current_version, one_line: unique('History review line again'), review_by: null } }));
  const cleared = await list(api, id);
  expect(cleared.current_version).toBe(withReview.current_version + 1);
  expect((await json<ApiPage>(await api.get(`/api/pages/${id}`))).review).toBeNull();
  const kept = await json<{ page: ApiPage }>(await api.post(`/api/pages/${id}/versions/${withReview.current_version}/bring-back`, { data: { base_version: cleared.current_version } }));
  expect(kept.page.review?.by).toBe(future);
  await context.close();
});
