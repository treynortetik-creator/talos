import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { expect, setState, test, violations, writes } from './helpers.ts';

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

