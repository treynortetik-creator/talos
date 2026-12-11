import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { expect, noSideways, setState, test, violations, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const TEAM_ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const P = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const WORDS = { title: 'Snow days: what we tell customers', one: "What to say when a truck can't get through.", body: "Tell the customer we'll call back by noon the next working day.", source: 'Depot meeting', date: '2026-12-07' };

async function fill(page: Page, over: Partial<typeof WORDS> = {}, skip: (keyof typeof WORDS)[] = []): Promise<void> {
  const w = { ...WORDS, ...over };
  const put = async (label: string, key: keyof typeof WORDS) => {
    if (skip.includes(key)) return;
    await page.getByLabel(label, { exact: true }).fill(w[key]);
  };
  await put('Title', 'title');
  await put('One line', 'one');
  await put('The page', 'body');
  await put('Source', 'source');
  await put('Source date', 'date');
}
const drafts = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));
const sentBody = async () => (await writes()).at(-1)!;

test('a curator: the fields, "Who it belongs to", and the three buttons', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await expect(page).toHaveTitle('New page for My team · Nyx');
  await expect(page.getByRole('link', { name: 'My team', exact: true }).first()).toBeVisible();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New page for My team');
  await expect(main(page)).toContainText('Everyone in Atlas will be able to read it.');
  for (const [label, hint] of [['One line', 'What the page is for, in one sentence.'], ['Source', 'Where this comes from.'], ['Source date', 'When the source was written.']] as const) {
    await expect(page.getByLabel(label, { exact: true })).toBeVisible();
    await expect(main(page)).toContainText(hint);
  }
  await expect(page.getByLabel('Title', { exact: true })).toBeVisible();
  await expect(page.getByLabel('The page', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Section', { exact: true })).toBeVisible();
  const belongs = page.getByRole('region', { name: 'Who it belongs to' });
  await expect(belongs).toContainText("You'll own this page. You're the curator for Atlas, so you can publish it yourself. The history will say you wrote it and approved it.");
  await expect(page.getByRole('button', { name: 'Publish to My team' })).toHaveClass(/btn-main/);
  await expect(page.getByRole('button', { name: 'Ask another curator first' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Throw it away' })).toHaveAttribute('href', '/team');
  await expect(page.getByRole('button', { name: 'Suggest a new page' })).toHaveCount(0);
  expect((await page.getByLabel('Title', { exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(48);
  expect(await axe(page)).toEqual([]);
});

test('Publish to My team: one call with approve_now, then the new page, which the curator owns', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Snow days: what we tell customers');
  await expect(main(page)).toContainText('My team, Atlas');
  await expect(main(page)).toContainText('You own this page.');
  await expect(page.getByText('Edit this page')).toHaveCount(0);
  await expect(page.getByText('Delete this page')).toHaveCount(0);
  const w = await sentBody();
  expect(w.origin).toBe(PUBLIC);
  expect(w.body).toEqual({
    new_page: { place: 'team', team_id: TEAM_ID },
    changes: { title: 'Snow days: what we tell customers', one_line: "What to say when a truck can't get through.", body: "Tell the customer we'll call back by noon the next working day." },
    reason: "What to say when a truck can't get through.",
    source: { text: 'Depot meeting', date: '2026-12-07' },
    approve_now: true,
  });
  expect(await violations()).toEqual([]);
  // it is on the list now
  await page.goto('/team');
  await expect(main(page)).toContainText('Atlas, 8 pages.');
  await expect(main(page).getByRole('link', { name: 'Snow days: what we tell customers' })).toBeVisible();
  expect(await drafts(page)).toEqual([]);
});

test('a section can be named (and trimmed); with none, none is sent', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page);
  await page.getByLabel('Section', { exact: true }).fill('  Phones ');
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  expect(((await sentBody()).body as { changes: object }).changes).toMatchObject({ section: 'Phones' });
  await page.goto('/team');
  await expect(main(page).getByRole('region', { name: 'Phones' }).getByRole('link', { name: 'Snow days: what we tell customers' })).toBeVisible();
});

test('Ask another curator first: the same call without approve_now; the list says it was sent, and the page is not there yet', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Ask another curator first' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.getByRole('status').filter({ hasText: 'Sent' })).toHaveText('Sent to Alex Example. The page shows up in My team when it is approved.');
  const w = await sentBody();
  expect((w.body as Record<string, unknown>).approve_now).toBeUndefined();
  expect((w.body as Record<string, unknown>).reviewer_id).toBeUndefined();
  await expect(main(page)).toContainText('Atlas, 7 pages.');
  await expect(main(page).getByRole('link', { name: 'Snow days: what we tell customers' })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await page.reload();
  await expect(page.getByText('Sent to Alex Example')).toHaveCount(0);
});

test('a member suggests: the plain words, one filled button, and no publish', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto('/team/new');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New page for My team');
  await expect(page.getByRole('region', { name: 'Who it belongs to' })).toContainText("A curator for Atlas decides if it goes in. You'll own it if they approve it.");
  await expect(page.getByRole('button', { name: 'Suggest a new page' })).toHaveClass(/btn-main/);
  await expect(page.getByRole('button', { name: /Publish|Ask another/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Throw it away' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  await fill(page);
  await page.getByRole('button', { name: 'Suggest a new page' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.getByRole('status').filter({ hasText: 'Sent' })).toHaveText('Sent to Ana. The page shows up in My team when it is approved.');
  const body = (await sentBody()).body as Record<string, unknown>;
  expect(body.approve_now).toBeUndefined();
  expect(body.new_page).toEqual({ place: 'team', team_id: TEAM_ID });
});

test('Company: a curator publishes (and has no other curator to ask); anyone else suggests; no team id is sent', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/company/new');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('New page for Company');
  await expect(main(page)).toContainText('Everyone in Example Co will be able to read it.');
  await expect(page.getByRole('region', { name: 'Who it belongs to' })).toContainText("You're the curator for Example Co");
  await expect(page.getByRole('button', { name: 'Publish to Company' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Ask another curator first' })).toHaveCount(0);
  await fill(page);
  await page.getByRole('button', { name: 'Publish to Company' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  await expect(main(page)).toContainText('Company, Example Co');
  expect(((await sentBody()).body as { new_page: object }).new_page).toEqual({ place: 'company' });
  await setState({ shell: 'atlasmember' });
  await page.goto('/company/new');
  await expect(page.getByRole('button', { name: 'Suggest a new page' })).toBeVisible();
  await fill(page);
  await page.getByRole('button', { name: 'Suggest a new page' }).click();
  await expect(page).toHaveURL(/\/company$/);
  await expect(page.getByRole('status').filter({ hasText: 'Sent' })).toHaveText('Sent to Ana. The page shows up in Company when it is approved.');
});

test('a source and its date are required: "Two things are missing", and nothing is sent', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page, {}, ['source', 'date']);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(/\/team\/new$/);
  const note = page.getByRole('region', { name: 'Two things are missing' });
  await expect(note).toContainText('A team page needs a source and its date before it can be sent.');
  await expect(note.locator('strong')).toBeFocused();
  await expect(page.getByLabel('Source', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Source date', { exact: true })).toHaveAttribute('aria-invalid', 'true');
  await expect(main(page)).toContainText('Add where this comes from.');
  await expect(main(page)).toContainText('Add the date of the source.');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  await expect(page.getByLabel('The page', { exact: true })).toHaveValue(WORDS.body);
  expect(await writes()).toEqual([]);
  expect(await axe(page)).toEqual([]);
  // one is put right: one is missing
  await page.getByLabel('Source', { exact: true }).fill('Depot meeting');
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page.getByRole('region', { name: 'One thing is missing' })).toBeVisible();
  await expect(main(page)).not.toContainText('Add where this comes from.');
  await expect(main(page)).toContainText('Add the date of the source.');
  expect(await writes()).toEqual([]);
  // the date is not a day: that field says so, and it is not "missing"
  await page.getByLabel('Source date', { exact: true }).evaluate((el: HTMLInputElement) => (el.type = 'text'));
  await page.getByLabel('Source date', { exact: true }).fill('2026-02-31');
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page.getByRole('region', { name: /missing/ })).toHaveCount(0);
  await expect(main(page)).toContainText('Check the source date.');
  expect(await writes()).toEqual([]);
});

test('the Company words, and the fields of the page itself, are refused before anything is sent', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto('/company/new');
  await fill(page, { title: '', one: '', body: '', source: '', date: '' });
  await page.getByRole('button', { name: 'Suggest a new page' }).click();
  await expect(page.getByRole('region', { name: 'Two things are missing' })).toContainText('A company page needs a source and its date before it can be sent.');
  await expect(main(page)).toContainText('Add a title.');
  await expect(main(page)).toContainText('Add a line about the page.');
  await expect(main(page)).toContainText('Add the words of the page.');
  expect(await writes()).toEqual([]);
  // with a source and its date but no title the note is not drawn; the title says what is wrong
  await fill(page, { title: '' });
  await page.getByRole('button', { name: 'Suggest a new page' }).click();
  await expect(page.getByRole('region', { name: /missing/ })).toHaveCount(0);
  await expect(page.getByLabel('Title', { exact: true })).toBeFocused();
  await expect(main(page)).toContainText('Add a title.');
  expect(await writes()).toEqual([]);
});

test('with scripts off the form sends, and refuses, the same', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page, {}, ['date']);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page.getByRole('region', { name: 'One thing is missing' })).toBeVisible();
  await expect(page.getByLabel('Source', { exact: true })).toHaveValue('Depot meeting');
  await page.getByLabel('Source date', { exact: true }).fill(WORDS.date);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Snow days: what we tell customers');
  await context.close();
});

test('a send the core refuses says so; one that may have got through says that, with the way to check, and never offers to send again', async ({ page }) => {
  await setState({ shell: 'atlas', write: 'forbidden' });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page.getByRole('region', { name: 'Nyx refused it. Nothing was sent.' })).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  expect(await drafts(page)).toHaveLength(1);
  // a 503, a 500: the page may be there, or waiting
  for (const write of ['down', 'error']) {
    await setState({ shell: 'atlas', write });
    await page.goto('/team/new');
    await fill(page);
    await page.getByRole('button', { name: 'Publish to My team' }).click();
    const note = page.getByRole('region', { name: 'That may have been sent' });
    await expect(note).toBeVisible();
    await expect(note).toContainText('Check My team before you send it again.');
    await expect(note.getByRole('link', { name: 'My team' })).toHaveAttribute('href', '/team');
    await expect(note.locator('strong')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Try sending again' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: /refused|didn't send/ })).toHaveCount(0);
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
    await expect(page.getByLabel('The page', { exact: true })).toHaveValue(WORDS.body);
    await expect(page.getByLabel('Source', { exact: true })).toHaveValue(WORDS.source);
    // the words are kept on the device too, and the buttons work again
    expect(await drafts(page)).toHaveLength(1);
    await expect(page.getByRole('button', { name: 'Publish to My team' })).toBeEnabled();
  }
  expect(await axe(page)).toEqual([]);
  // the company's note says its own name
  await setState({ shell: 'atlas', write: 'down' });
  await page.goto('/company/new');
  await fill(page);
  await page.getByRole('button', { name: 'Publish to Company' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' }).getByRole('link', { name: 'Company' })).toHaveAttribute('href', '/company');
});

test('a place that has gone, or a team the person has left, keeps every word and says so (no error page)', async ({ page }) => {
  await setState({ shell: 'atlas', write: 'gone' });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  const note = page.getByRole('region', { name: "That place isn't there any more" });
  await expect(note).toContainText('Your words are still below.');
  await expect(note.locator('strong')).toBeFocused();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  await expect(page.getByLabel('The page', { exact: true })).toHaveValue(WORDS.body);
  expect(await drafts(page)).toHaveLength(1);
  expect(await axe(page)).toEqual([]);
  // left the team while writing
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page);
  await setState({ shell: 'noteam' });
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  const none = page.getByRole('region', { name: "You're not in a team yet" });
  await expect(none).toContainText('Your words are still below.');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  await expect(page).toHaveURL(/\/team\/new/);
  expect(await writes()).toEqual([]);
  expect(await drafts(page)).toHaveLength(1);
});

test('nobody who could decide: the core\'s own refusal is said in plain words', async ({ page }) => {
  await setState({ shell: 'atlasmember', write: 'nobody' });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Suggest a new page' }).click();
  await expect(page.getByRole('alert')).toHaveText('Nobody can decide on pages here yet. Ask to be made a curator.');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  expect(await axe(page)).toEqual([]);
});

test('one press sends one page: a double click makes one call, and the buttons say they are busy', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.route('**/team/new?/publish', async (route) => {
    await new Promise((ok) => setTimeout(ok, 400)); // (a slow answer, so the second press comes while the first is on its way)
    await route.continue();
  });
  await page.goto('/team/new');
  await fill(page);
  const publish = page.getByRole('button', { name: 'Publish to My team' });
  await publish.dblclick();
  await expect(publish).toBeDisabled();
  await expect(publish).toHaveAttribute('aria-busy', 'true');
  await expect(page.getByRole('button', { name: 'Ask another curator first' })).toBeDisabled();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  expect(await writes()).toHaveLength(1);
});

test('after a failure the buttons work again (a second press is possible)', async ({ page }) => {
  await setState({ shell: 'atlasmember', write: 'forbidden' });
  await page.goto('/team/new');
  await fill(page);
  const suggest = page.getByRole('button', { name: 'Suggest a new page' });
  await suggest.click();
  await expect(page.getByRole('region', { name: 'Nyx refused it. Nothing was sent.' })).toBeVisible();
  await expect(suggest).toBeEnabled();
  await expect(suggest).not.toHaveAttribute('aria-busy', 'true');
  await setState({ shell: 'atlasmember' });
  await suggest.click();
  await expect(page).toHaveURL(/\/team$/);
});

test('a form that is posted twice (scripts off, a double click) is sent once; the second says it may have been sent and never redirects', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  const token = await page.locator('input[name=token]').inputValue();
  expect(token).toMatch(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/);
  const form = { title: WORDS.title, one_line: WORDS.one, body: WORDS.body, source_text: WORDS.source, source_date: WORDS.date, section: '', token };
  const post = () => page.request.post('/team/new?/publish', { form, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(), post()]);
  const done = [a, b].filter((r) => r.status() === 303);
  const again = [a, b].filter((r) => r.status() === 503);
  expect([done.length, again.length]).toEqual([1, 1]);
  expect(done[0]!.headers().location).toBe(`/page/${P(101)}`);
  const html = await again[0]!.text();
  expect(html).toContain('That may have been sent');
  expect(html).toContain(WORDS.title); // (the words are in the form again)
  expect(await writes()).toHaveLength(1);
  // a new form has a new token
  await page.goto('/team/new');
  expect(await page.locator('input[name=token]').inputValue()).not.toBe(token);
});

test('a form that was already sent, sent again from a cached copy (scripts off, Back): "may have been sent", the words kept, nothing sent, no redirect', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  const token = await page.locator('input[name=token]').inputValue();
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  // the cached form is posted again, as Back to it and a second press would
  const again = await page.request.post('/team/new?/publish', { form: { title: WORDS.title, one_line: WORDS.one, body: WORDS.body, source_text: WORDS.source, source_date: WORDS.date, section: '', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  expect(again.status()).toBe(503);
  expect(await again.text()).toContain('That may have been sent');
  expect(await writes()).toHaveLength(1);
  await context.close();
});

test('a double click whose first post fails: the second says "may have been sent" too, and nothing is lost', async ({ page }) => {
  await setState({ shell: 'atlas', write: 'down' });
  await page.goto('/team/new');
  const token = await page.locator('input[name=token]').inputValue();
  const form = { title: WORDS.title, one_line: WORDS.one, body: WORDS.body, source_text: WORDS.source, source_date: WORDS.date, section: '', token };
  const post = () => page.request.post('/team/new?/publish', { form, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(), post()]);
  expect([a.status(), b.status()]).toEqual([503, 503]);
  for (const r of [a, b]) {
    const html = await r.text();
    expect(html).toContain('That may have been sent');
    expect(html).toContain(WORDS.title);
  }
  expect(await writes()).toHaveLength(1);
});

test('a token that is not signed for this person and this form is refused, and nothing is sent', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  const mine = await page.locator('input[name=token]').inputValue();
  await page.goto('/company/new');
  const company = await page.locator('input[name=token]').inputValue();
  const form = { title: WORDS.title, one_line: WORDS.one, body: WORDS.body, source_text: WORDS.source, source_date: WORDS.date, section: '' };
  const post = (token: string | null) => page.request.post('/team/new?/publish', { form: { ...form, ...(token === null ? {} : { token }) }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  for (const token of [null, 'nope', company, mine.replace(/.$/, (c) => (c === '0' ? '1' : '0'))]) {
    const r = await post(token);
    expect(r.status(), String(token)).toBe(403);
    expect(await r.text()).toContain('Nyx refused it. Nothing was sent.');
  }
  // another person's token (ben's), used by ana
  await setState({ shell: 'atlasmember' });
  await page.goto('/team/new');
  const bens = await page.locator('input[name=token]').inputValue();
  await setState({ shell: 'atlas' });
  expect((await post(bens)).status()).toBe(403);
  expect(await writes()).toEqual([]);
  // and her own is good
  await page.goto('/team/new');
  expect((await post(await page.locator('input[name=token]').inputValue())).status()).toBe(303);
});

test('the answer is lost after the request went out (the server acted): "may have been sent", the words and the draft kept, and sending again does not send twice', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.route('**/team/new?/publish', async (route) => {
    await route.fetch(); // (the request reaches Nyx, which acts on it)
    await route.abort(); // (and the answer never gets back)
  });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  const note = page.getByRole('region', { name: 'That may have been sent' });
  await expect(note).toBeVisible();
  await expect(note.locator('strong')).toBeFocused();
  await expect(note.getByRole('link', { name: 'My team' })).toHaveAttribute('href', '/team');
  await expect(page.getByRole('button', { name: 'Try sending again' })).toHaveCount(0);
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  expect(await writes()).toHaveLength(1);
  expect(await drafts(page)).toHaveLength(1);
  // the person sends it again (the token is the same: it was spent): Nyx says it may have been sent, and sends nothing
  await page.unroute('**/team/new?/publish');
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  await expect(page).toHaveURL(/\/team\/new$/);
  expect(await writes()).toHaveLength(1);
  expect(await drafts(page)).toHaveLength(1);
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  expect(await axe(page)).toEqual([]);
});

test('the answer is lost before the request went out (nothing reached Nyx): the same words, and sending again works on the same token', async ({ page }) => {
  await setState({ shell: 'atlas' });
  let block = true;
  await page.route('**/team/new?/publish', (route) => (block ? route.abort() : route.continue()));
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  expect(await writes()).toEqual([]);
  block = false;
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  expect(await writes()).toHaveLength(1);
});

test('Enter in a box never sends: not as a curator with another curator to ask, not as a curator with no one to ask, not as a member', async ({ page }) => {
  for (const [shell, path, box] of [['atlas', '/team/new', 'Title'], ['atlas', '/company/new', 'Source'], ['atlasmember', '/team/new', 'Title']] as const) {
    await setState({ shell });
    await page.goto(path);
    await fill(page);
    await page.getByLabel(box, { exact: true }).press('Enter');
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
    await expect(page.getByLabel('The page', { exact: true })).toHaveValue(WORDS.body);
    expect(await writes(), `${shell} ${path}`).toEqual([]);
    // the buttons are still there to press, and the same token still works
    await expect(page.getByRole('button', { name: /^(Publish to|Suggest a new page)/ }).first()).toBeEnabled();
  }
  // with scripts off the form's own action is the same: nothing is sent either
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  const token = await page.locator('input[name=token]').inputValue();
  const r = await page.request.post('/team/new', { form: { title: WORDS.title, one_line: WORDS.one, body: WORDS.body, source_text: WORDS.source, source_date: WORDS.date, section: '', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  expect(r.status()).toBeLessThan(500);
  expect(await writes()).toEqual([]);
});

test('Try sending again repeats the button that was pressed: Ask another curator, not Publish', async ({ page }) => {
  // Nyx falters for a moment when asked who the person is (the second time since the page opened): the server answers that nothing was sent
  await setState({ shell: 'atlas', failMe: 2 });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Ask another curator first' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  expect(await writes()).toEqual([]);
  const requests: string[] = [];
  page.on('request', (r) => r.method() === 'POST' && requests.push(new URL(r.url()).search));
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(page).toHaveURL(/\/team$/);
  expect(requests).toEqual(['?/ask']);
  const w = await writes();
  expect(w).toHaveLength(1);
  expect((w[0]!.body as Record<string, unknown>).approve_now).toBeUndefined();
  await expect(page.getByRole('status').filter({ hasText: 'Sent to Alex Example.' })).toBeVisible();
});

test('with scripts off, Try sending again repeats the same button too', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  // Nyx falters for a moment when asked who is in the team (the second time it is asked since the page opened): nothing was sent
  await setState({ shell: 'atlas', failMe: 2 });
  await page.goto('/team/new');
  await fill(page);
  await page.getByRole('button', { name: 'Ask another curator first' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  expect(await writes()).toEqual([]);
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(page).toHaveURL(/\/team$/);
  const w = await writes();
  expect(w).toHaveLength(1);
  expect((w[0]!.body as Record<string, unknown>).approve_now).toBeUndefined();
  await context.close();
});

test('a member who tries to publish is refused by the server (the page only hides what it would refuse)', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto('/team/new');
  await fill(page);
  // the page offers no publish button to a member; a post made by hand is refused by the core, and nothing is made
  const token = await page.locator('input[name=token]').inputValue();
  const res = await page.request.post('/team/new?/publish', { form: { title: 'x', one_line: 'x', body: 'x', source_text: 'x', source_date: '2026-12-07', section: '', token }, headers: { origin: PUBLIC } });
  expect(res.status()).toBe(403);
  expect(await violations()).toEqual([]);
});

test('the draft is kept on this device as the person types, comes back, and goes when it is sent or thrown away', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await expect(page.locator('form[data-ready]')).toBeAttached();
  await expect(main(page)).not.toContainText('Not sent yet.');
  await fill(page);
  await expect(main(page)).toContainText('Not sent yet. Your draft is kept on this device as you type.');
  expect(await drafts(page)).toHaveLength(1);
  await page.goto('/team');
  await page.goto('/team/new');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue(WORDS.title);
  await expect(page.getByLabel('The page', { exact: true })).toHaveValue(WORDS.body);
  await expect(page.getByLabel('Source date', { exact: true })).toHaveValue(WORDS.date);
  // Throw it away: the draft is gone, and so is the form
  await page.getByRole('link', { name: 'Throw it away' }).click();
  await expect(page).toHaveURL(/\/team$/);
  expect(await drafts(page)).toEqual([]);
  await page.goto('/team/new');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('');
  // the draft of Company is its own
  await fill(page, { title: 'Team words' });
  await page.goto('/company/new');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('');
  await page.goto('/team/new');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Team words');
  // sent: the draft is cleared
  await fill(page);
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  expect(await drafts(page)).toEqual([]);
  // ... and the form is empty again
  await page.goto('/team/new');
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('');
});

test('a draft belongs to the person: it is keyed by the device key, never by a name', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await expect(page.locator('form[data-ready]')).toBeAttached();
  await fill(page, { title: 'Private' });
  const keys = await drafts(page);
  expect(keys).toHaveLength(1);
  expect(keys[0]).toMatch(/^nyx-draft:[0-9a-f]{16,}:new-team$/);
  expect(keys[0]).not.toMatch(/ana|atlas/i);
});

test('from 320 to 1280 wide nothing scrolls sideways, and there are no console errors; main buttons are full width on a phone', async ({ page }) => {
  const errors: string[] = [];
  // (the browser logs a refused post, a 422, as a failed resource: that is the refusal being shown, not an error of the app)
  page.on('console', (m) => m.type() === 'error' && !/status of 422/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await setState({ shell: 'atlas' });
  for (const [path, submit] of [['/team/new', 'Publish to My team'], ['/company/new', 'Publish to Company']] as const) {
    await page.goto(path);
    await page.getByRole('button', { name: submit }).click(); // the empty form is refused: the note and every field's words are on the page
    await expect(page.getByRole('region', { name: 'Two things are missing' })).toBeVisible();
    for (const width of [320, 390, 699, 700, 768, 820, 900, 1024, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
    await page.setViewportSize({ width: 390, height: 900 });
    const btn = (await page.getByRole('button', { name: submit }).boundingBox())!;
    const form = (await page.locator('form').boundingBox())!;
    expect(btn.width).toBeGreaterThan(form.width - 2);
    expect(await axe(page)).toEqual([]);
  }
  expect(errors).toEqual([]);
});

test('a source link and a review day: both optional, checked before sending, and sent when given', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await fill(page);
  await expect(main(page)).toContainText("We'll ask you to check it then.");
  await page.getByLabel('Source link', { exact: true }).fill('ftp://example.com/x');
  await page.getByLabel('Review by', { exact: true }).fill('2027-05-19');
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(main(page)).toContainText('Check the link.');
  expect(await writes()).toEqual([]);
  await page.getByLabel('Source link', { exact: true }).fill('https://example.com/notes/42');
  await page.getByRole('button', { name: 'Publish to My team' }).click();
  await expect(page).toHaveURL(new RegExp(`/page/${P(101)}$`));
  const w = await sentBody();
  expect(w.body).toMatchObject({ review_by: '2027-05-19', source: { text: 'Depot meeting', link: 'https://example.com/notes/42', date: '2026-12-07' } });
  const pg = await (await page.request.get(`http://127.0.0.1:44940/__page?id=${P(101)}`)).json();
  expect(pg.source.link).toBe('https://example.com/notes/42');
  expect(pg.review.by).toBe('2027-05-19');
});
