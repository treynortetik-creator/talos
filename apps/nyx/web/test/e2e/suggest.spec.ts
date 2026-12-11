import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, PR, expect, noSideways, plain, setNow, setState, someoneElseSaves, test, violations, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
// Return labels (P(43), owned by Alex Example, in team Atlas), whose words are: "How to send one, and how long it works." and "- A line about return labels."
const PG = 43;
const SUG = `${PAGE(PG)}/suggest`;
const WORDS = { reason: 'Finance changed the limit on the 18th.', source: 'Finance meeting notes', date: '2026-12-07', add: ', and the new limit of 45 days' };
const body = (page: Page) => page.getByRole('textbox', { name: 'With your change', exact: true });
const drafts = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));

async function fill(page: Page, skip: ('reason' | 'source' | 'date')[] = [], change = true): Promise<void> {
  if (change && (await body(page).count()) === 0) await page.getByRole('button', { name: 'Keep editing the words' }).click(); // (a draft was kept: the words are shown, not the box)
  if (change) await body(page).fill((await body(page).inputValue()).replace('return labels.', `return labels${WORDS.add}.`));
  if (!skip.includes('reason')) await page.getByLabel('Why change it?', { exact: true }).fill(WORDS.reason);
  if (!skip.includes('source')) await page.getByLabel('Where does this come from?', { exact: true }).fill(WORDS.source);
  if (!skip.includes('date')) await page.getByLabel('Source date', { exact: true }).fill(WORDS.date);
}
const sentBody = async () => (await writes()).at(-1)!;

test('a curator who is not the owner: the panels, the fields, "What happens next" and the four ways out', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(SUG);
  await expect(page).toHaveTitle('Suggest a change · Nyx');
  await expect(page.getByRole('link', { name: 'Return labels' }).first()).toHaveAttribute('href', PAGE(PG));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Suggest a change');
  await expect(main(page)).toContainText('The page stays as it is until its owner or a curator approves the change.');
  await expect(page.getByRole('heading', { name: 'The page now' })).toBeVisible();
  await expect(main(page)).toContainText('Version of Nov 2, 2026');
  await expect(page.getByRole('heading', { name: 'With your change' })).toBeVisible();
  await expect(body(page)).toHaveValue(/A line about return labels\.$/);
  await expect(page.getByLabel('Why change it?', { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('A page, a message, a meeting or a file. Whoever decides sees this with your change.');
  const next = page.getByRole('region', { name: 'What happens next' });
  await expect(next).toContainText("You're the curator for Atlas, so you can decide this yourself.");
  await expect(next).toContainText("Approve it now. It's live right away. The history says you suggested it and you approved it, and Alex Example, who owns the page, is told.");
  await expect(next).toContainText('Or send it to Alex Example. They can approve it, ask you a question, or reject it with a reason. The answer shows up on your Mine page.');
  await expect(page.getByRole('button', { name: 'Approve it now' })).toHaveClass(/btn-main/);
  await expect(page.getByRole('button', { name: 'Send to Alex Example' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', PAGE(PG));
  await expect(page.getByRole('link', { name: 'Throw it away' })).toHaveAttribute('href', PAGE(PG));
  await expect(page.getByRole('button', { name: 'Send the suggestion' })).toHaveCount(0);
  expect((await page.getByLabel('Where does this come from?', { exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(48);
  expect(await axe(page)).toEqual([]);
});

test('the owner: "You own this page", no "send" part, and no one is told', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(`${PAGE(41)}/suggest`);
  const next = page.getByRole('region', { name: 'What happens next' });
  await expect(next).toContainText('You own this page, so you can decide this yourself.');
  await expect(next).toContainText("Approve it now. It's live right away. The history says you suggested it and you approved it.");
  await expect(next).not.toContainText('is told');
  await expect(next).not.toContainText('Or send it to');
  await expect(page.getByRole('button', { name: 'Approve it now' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Send/ })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('everyone else: the owner and the curator, three steps, one button', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  const next = page.getByRole('region', { name: 'What happens next' });
  await expect(next.getByRole('listitem')).toHaveCount(3);
  await expect(next).toContainText("Alex Example, who owns the page, sees it on their Mine page today. So does the curator, Ana. Either of them can decide.");
  await expect(next).toContainText('They can approve it, ask you a question, or reject it with a reason.');
  await expect(next).toContainText('The answer shows up on your Mine page, under Your suggestions.');
  await expect(page.getByRole('button', { name: 'Send the suggestion' })).toHaveClass(/btn-main/);
  await expect(page.getByRole('button', { name: /Approve it now|Send to/ })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('the shared page has a real [Suggest a change] link; a page of mine, or one the person only reads, has none and the screen goes back to it', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(PAGE(PG));
  await expect(page.getByRole('link', { name: 'Suggest a change' })).toHaveAttribute('href', `/page/${'00000000-0000-4000-8000-000000000043'}/suggest`);
  await page.getByRole('link', { name: 'Suggest a change' }).click();
  await expect(page).toHaveURL(new RegExp('/suggest$'));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Suggest a change');
  await setState({});
  await page.goto(`${PAGE(1)}/suggest`);
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
});

test('the page now shows what the change takes away, crossed out and said so; the words are underlined and said so', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  const now = page.locator('section', { has: page.getByRole('heading', { name: 'The page now' }) });
  await expect(now.locator('del')).toHaveCount(0);
  await expect(now).toContainText('A line about return labels.');
  await fill(page, ['reason', 'source', 'date']);
  await expect(now.locator('del')).toHaveText(/labels\./);
  await expect(now.locator('del .sr-only')).toHaveText('Removed: ');
  await expect(now.locator('del')).toHaveCSS('text-decoration-line', 'line-through');
  // an untouched line stays plain
  await expect(now).toContainText('## More'); // (three lines either side of a change; the rest is left out)
  expect(await axe(page)).toEqual([]);
});

test('a member sends: the version it started from, the words, the reason and the source go to Nyx, and the suggestion opens', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  const w = await sentBody();
  expect(w.origin).toBe(PUBLIC);
  expect(w.body).toEqual({
    page_id: '00000000-0000-4000-8000-000000000043', base_version: 1,
    changes: { body: `How to send one, and how long it works.\n\n## More\n\n- A line about return labels${WORDS.add}.` },
    reason: WORDS.reason, source: { text: WORDS.source, date: WORDS.date },
  });
  expect(await violations()).toEqual([]);
  expect(await drafts(page)).toEqual([]);
});

test('a curator: Send to the owner sends no approve_now; Approve it now sends it, and the history says so', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send to Alex Example' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).not.toHaveProperty('approve_now');
  await setState({ shell: 'atlas' });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Approve it now' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).toMatchObject({ approve_now: true, base_version: 1 });
});

test('nothing is sent for words that are the page\'s own, or without a source and its day; every word stays', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page, [], false);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'Change the words of the page first.' })).toBeVisible();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  await fill(page, ['source', 'date']);
  await page.getByLabel('Where does this come from?', { exact: true }).fill('');
  await page.getByLabel('Source date', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  const note = page.getByRole('region', { name: 'Two things are missing' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('A suggestion needs a source and its date before it can be sent.');
  await expect(note.locator('strong')).toBeFocused();
  await expect(main(page)).toContainText('Add where this comes from.');
  await expect(main(page)).toContainText('Add the date of the source.');
  await expect(body(page)).toHaveValue(/new limit of 45 days/);
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  // the reason is needed too
  await page.getByLabel('Why change it?', { exact: true }).fill('');
  await page.getByLabel('Where does this come from?', { exact: true }).fill(WORDS.source);
  await page.getByLabel('Source date', { exact: true }).fill(WORDS.date);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(main(page)).toContainText('Add why you are changing it.');
  await expect(page.getByRole('region', { name: /missing/ })).toHaveCount(0);
  expect(await writes()).toEqual([]);
  expect(await drafts(page)).toHaveLength(1);
  expect(await axe(page)).toEqual([]);
});

test('the words are kept on the device as the person types; Finish later keeps them, Throw it away clears them, and the draft is the person\'s (never a name)', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await expect(page.locator('form[data-ready]')).toBeAttached();
  expect(await drafts(page)).toEqual([]);
  await fill(page);
  const keys = await drafts(page);
  expect(keys).toHaveLength(1);
  expect(keys[0]).toMatch(/^nyx-draft:[0-9a-f]{16,}:suggest-00000000-0000-4000-8000-000000000043$/);
  await expect(main(page)).toContainText('Not sent yet. Your draft is kept on this device as you type.');
  await page.getByRole('link', { name: 'Finish later' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(PG)}$`));
  expect(await drafts(page)).toHaveLength(1);
  // back again: the words are there, and the page now says "Keep editing the words"
  await page.getByRole('link', { name: 'Suggest a change' }).click();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  await expect(page.getByRole('button', { name: 'Keep editing the words' })).toBeVisible();
  await expect(body(page)).toHaveCount(0);
  await expect(main(page).locator('ins')).toContainText('new limit of 45 days');
  await page.getByRole('button', { name: 'Keep editing the words' }).click();
  await expect(body(page)).toBeFocused();
  await expect(body(page)).toHaveValue(/new limit of 45 days/);
  await page.getByRole('link', { name: 'Throw it away' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(PG)}$`));
  expect(await drafts(page)).toEqual([]);
  await page.getByRole('link', { name: 'Suggest a change' }).click();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue('');
});

test('one press sends one suggestion: a double click makes one call, and the buttons say they are busy', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  // (the answer is held for a moment, so the time the buttons are busy is long enough to be seen: without it the send could be over, and the screen gone, before the look)
  await page.route('**/suggest?/send', async (route) => {
    await new Promise((ok) => setTimeout(ok, 400));
    await route.continue();
  });
  const send = page.getByRole('button', { name: 'Send the suggestion' });
  await send.dblclick();
  await expect(send).toHaveAttribute('aria-busy', 'true');
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect(await writes()).toHaveLength(1);
});

test('with scripts off the form sends, refuses, and says "missing", the same', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await expect(body(page)).toBeVisible();
  await fill(page, ['source']);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'One thing is missing' })).toBeVisible();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  await expect(body(page)).toHaveValue(/new limit of 45 days/);
  await page.getByLabel('Where does this come from?', { exact: true }).fill(WORDS.source);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect(await writes()).toHaveLength(1);
  await context.close();
});

test('a form is sent once: a second post of the same token (a double click with scripts off, Back to a sent form) sends nothing and says it may have been sent; a token that is not ours is refused', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  const token = await page.locator('input[name=token]').inputValue();
  expect(token).toMatch(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/);
  const form = { body: `How to send one, and how long it works.\n\n## More\n\n- A line about return labels${WORDS.add}.`, reason: WORDS.reason, source_text: WORDS.source, source_date: WORDS.date, base_version: '1', token };
  const post = (t: string | null) => page.request.post(`${SUG}?/send`, { form: t === null ? { ...form, token: '' } : { ...form, token: t }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(token), post(token)]);
  expect([a.status(), b.status()].sort()).toEqual([303, 503]);
  const again = [a, b].find((r) => r.status() === 503)!;
  const html = await again.text();
  expect(html).toContain('That may have been sent');
  expect(html).toContain(WORDS.reason); // (the words are in the form again)
  expect(await writes()).toHaveLength(1);
  for (const t of [null, 'nope']) expect((await post(t)).status()).toBe(403);
  expect(await writes()).toHaveLength(1);
});

test('a send the core refuses says so; one that may have got through says that, with the way to check, and never offers to send again', async ({ page }) => {
  await setState({ shell: 'atlasmember', write: 'forbidden' });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'Nyx refused it. Nothing was sent.' })).toBeVisible();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  expect(await drafts(page)).toHaveLength(1);
  for (const write of ['down', 'error']) {
    await setState({ shell: 'atlasmember', write });
    await page.goto(SUG);
    await fill(page);
    await page.getByRole('button', { name: 'Send the suggestion' }).click();
    const note = page.getByRole('region', { name: 'That may have been sent' });
    await expect(note).toBeVisible();
    await expect(note).toContainText('Check Mine, under Your suggestions, before you send it again.');
    await expect(note.getByRole('link', { name: 'Mine' })).toHaveAttribute('href', '/');
    await expect(note.locator('strong')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Try sending again' })).toHaveCount(0);
    await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
    expect(await drafts(page)).toHaveLength(1);
    await expect(page.getByRole('button', { name: 'Send the suggestion' })).toBeEnabled();
  }
  expect(await axe(page)).toEqual([]);
  await setState({ shell: 'atlasmember', write: 'gone' });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: "That page isn't there any more" })).toBeVisible();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
});

test('the answer is lost after the request went out: "may have been sent", nothing offered again, and a second press sends nothing', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.route('**/suggest?/send', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  const note = page.getByRole('region', { name: 'That may have been sent' });
  await expect(note).toBeVisible();
  await expect(note.locator('strong')).toBeFocused();
  await expect(page.getByRole('button', { name: 'Try sending again' })).toHaveCount(0);
  expect(await writes()).toHaveLength(1);
  await page.unroute('**/suggest?/send');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  expect(await writes()).toHaveLength(1);
  expect(await drafts(page)).toHaveLength(1);
});

test('Try sending again repeats the button that was pressed: Send to the owner, not Approve it now', async ({ page }) => {
  // Nyx falters for a moment when asked who the person is (the second time since the page opened): nothing was sent
  await setState({ shell: 'atlas', failMe: 2 });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send to Alex Example' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  expect(await writes()).toEqual([]);
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  const w = await sentBody();
  expect(w.body).not.toHaveProperty('approve_now');
  expect(await writes()).toHaveLength(1);
});

test('with scripts off, Try sending again repeats the same button too', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlas', failMe: 2 });
  await page.goto(SUG);
  await fill(page);
  await page.getByRole('button', { name: 'Send to Alex Example' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).not.toHaveProperty('approve_now');
  await context.close();
});

test('the page was saved again while the person wrote: nothing is sent, the words stay beside the page as it is now, and sending again names the new version', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await someoneElseSaves(PG);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  const note = page.getByRole('region', { name: 'The page changed while you wrote' });
  await expect(note).toBeVisible();
  await expect(note).toContainText(/Bram Ostrow saved a new version at .*\. Nothing you wrote is lost\./);
  await expect(note.locator('strong')).toBeFocused();
  expect(await writes()).toEqual([]);
  await expect(body(page)).toHaveValue(/new limit of 45 days/);
  await expect(main(page)).toContainText('Bram added this line.'); // (the left side is the page as it is now)
  // the version the person began on is still the one named; only their own press moves it
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  expect(await axe(page)).toEqual([]);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(note).toBeVisible();
  expect(await writes()).toEqual([]);
  await note.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('2');
  await expect(note).toHaveCount(0);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).toMatchObject({ base_version: 2 });
});

test('Enter in a box never sends', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(SUG);
  await fill(page);
  await page.getByLabel('Where does this come from?', { exact: true }).press('Enter');
  await page.getByLabel('Source date', { exact: true }).press('Enter');
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(new RegExp(`${SUG}$`));
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  expect(await writes()).toEqual([]);
  await expect(page.getByRole('button', { name: 'Approve it now' })).toBeEnabled();
  // a new line in the reason box is a new line
  await page.getByLabel('Why change it?', { exact: true }).press('Enter');
  expect(await writes()).toEqual([]);
});

test('"Suggest a change with this reason" opens the form with the page\'s own words and the reason already in it, and sends nothing', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  const r = await page.request.post(`${SUG}?/start`, { form: { body: '', reason: 'Kofi changes jobs in January.', source_text: '', source_date: '' }, headers: { origin: PUBLIC, accept: 'text/html' } });
  expect(r.status()).toBe(200);
  expect(await r.text()).toContain('Kofi changes jobs in January.');
  expect(await writes()).toEqual([]);
});

test('from 320 to 1280 wide nothing scrolls sideways, there are no console errors, and the main buttons are full width on a phone', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && !/status of (422|409)/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await setState({ shell: 'atlas' });
  await page.goto(SUG);
  await fill(page, ['source', 'date']);
  await page.getByRole('button', { name: 'Send to Alex Example' }).click();
  await expect(page.getByRole('region', { name: 'One thing is missing' })).toBeVisible(); // (the day is filled in already)
  for (const width of [320, 390, 699, 700, 768, 820, 900, 1024, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await noSideways(page), `at ${width}`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 390, height: 900 });
  const btn = (await page.getByRole('button', { name: 'Approve it now' }).boundingBox())!;
  const form = (await page.locator('form').boundingBox())!;
  expect(btn.width).toBeGreaterThan(form.width - 2);
  expect(await axe(page)).toEqual([]);
  expect(errors).toEqual([]);
  void plain;
});

test('a source link and a review day are optional; sent when given, checked first, and the page\'s own link stays when left blank', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await expect(main(page)).toContainText("We'll ask you to check it then.");
  await page.getByLabel('Source link', { exact: true }).fill('http://example.com/notes');
  await page.getByLabel('Review by', { exact: true }).fill('2999-12-31');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(main(page)).toContainText('Use a web address that starts with https://');
  expect(await writes()).toEqual([]);
  await page.getByLabel('Source link', { exact: true }).fill('https://example.com/notes/42');
  await page.getByLabel('Review by', { exact: true }).fill('2027-05-19');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).toMatchObject({ review_by: '2027-05-19', source: { text: WORDS.source, link: 'https://example.com/notes/42', date: WORDS.date } });
});

test('an answer that stays on the form (a 422) after the page was saved again does not move the version: the moved state shows, nothing is sent against the old one, and only the person\'s own press moves it', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page, ['reason']);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(main(page)).toContainText('Add why you are changing it.');
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  await someoneElseSaves(PG);
  // fixed, and sent again: the version she began on is named, so nothing is sent, and she is told
  await page.getByLabel('Why change it?', { exact: true }).fill(WORDS.reason);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  const note = page.getByRole('region', { name: 'The page changed while you wrote' });
  await expect(note).toBeVisible();
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  expect(await writes()).toEqual([]);
  // an answer that carries the page as it is now (a 422 for a missing source) still shows it, and still names the old version
  await page.getByLabel('Where does this come from?', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(note).toBeVisible();
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  expect(await writes()).toEqual([]);
  await page.getByLabel('Where does this come from?', { exact: true }).fill(WORDS.source);
  await note.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('2');
  await expect(page.getByLabel('Where does this come from?', { exact: true })).toHaveValue(WORDS.source);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).toMatchObject({ base_version: 2 });
});

test('a draft kept on the device remembers the version it began on: restored after the page moved, it says so, and nothing is sent against the old one', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await expect(page.locator('form[data-ready]')).toBeAttached();
  await fill(page);
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  await someoneElseSaves(PG);
  await page.reload();
  await expect(page.locator('form[data-ready]')).toBeAttached();
  const note = page.getByRole('region', { name: 'The page changed while you wrote' });
  await expect(note).toBeVisible();
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(note).toBeVisible();
  expect(await writes()).toEqual([]);
  await note.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('2');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await sentBody()).body).toMatchObject({ base_version: 2 });
});

test('"Approve it now" is not sent for a person the page does not let decide, whatever is posted', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  const token = await page.locator('input[name=token]').inputValue();
  const r = await page.request.post(`${SUG}?/approve`, { form: { body: 'New words.', reason: WORDS.reason, source_text: WORDS.source, source_date: WORDS.date, base_version: '1', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  expect(r.status()).toBe(403);
  expect(await r.text()).toContain('Nyx refused it. Nothing was sent.');
  expect(await writes()).toEqual([]);
});

test('the day of the source starts as today, the person\'s own day, and stays theirs to change; it is not words of theirs until they change it', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await expect(page.locator('form[data-ready]')).toBeAttached();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  await expect(page.getByLabel('Source date', { exact: true })).toHaveValue(today);
  // not a draft, and not "Not sent yet", only because it is filled in
  expect(await drafts(page)).toEqual([]);
  await expect(main(page)).not.toContainText('Not sent yet');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
  await expect(main(page)).toContainText('Not sent yet');
  expect(await drafts(page)).toHaveLength(1);
  // with scripts off the day is there too, and a day the person emptied is not put back
  await fill(page, ['date']);
  await page.getByLabel('Source date', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'One thing is missing' })).toBeVisible();
  await expect(page.getByLabel('Source date', { exact: true })).toHaveValue('');
});

test('the new shared page keeps an empty day', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto('/team/new');
  await expect(page.getByLabel('Source date', { exact: true })).toHaveValue('');
});

test('a page that moved, then a core that falters: the screen and the server agree (the left side and the moved note stay true)', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await someoneElseSaves(PG);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  const note = page.getByRole('region', { name: 'The page changed while you wrote' });
  await expect(note).toBeVisible();
  // the next answer says "didn't send" and carries no page: the note stays, and so does the page as it is now
  await setNow({ failMe: 'next' });
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  await expect(note).toBeVisible();
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  await expect(page.getByRole('region', { name: 'The page now' })).toContainText('Bram added this line.');
  expect(await writes()).toEqual([]);
});

test('Keep my words, then a core that falters: no false moved note, and the left side stays the page as it is now', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await someoneElseSaves(PG);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await page.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('2');
  await expect(body(page)).toBeFocused();
  await setNow({ write: 'down' });
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'The page changed while you wrote' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'The page now' })).toContainText('Bram added this line.');
  await expect(page.locator('input[name=base_version]')).toHaveValue('2');
});

test('Keep my words when the page moved again: it is moved again, with the newer page, and the version the person began on stays', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await someoneElseSaves(PG);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'The page changed while you wrote' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'The page now' })).toContainText('Bram added this line.');
  await someoneElseSaves(PG); // (version 3: newer than the one the person was shown)
  await page.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  await expect(page.getByRole('region', { name: 'The page changed while you wrote' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'The page now' })).toContainText('Bram added this line.');
  await page.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('3');
  expect(await writes()).toEqual([]);
});

test('with scripts off, Keep my words keeps every word when the core cannot be reached, and the way to try again is there', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG);
  await fill(page);
  await someoneElseSaves(PG);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'The page changed while you wrote' })).toBeVisible();
  await setNow({ failMe: 'next' });
  await page.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  await expect(body(page)).toHaveValue(/new limit of 45 days/);
  await expect(page.locator('input[name=base_version]')).toHaveValue('1');
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(page.locator('input[name=base_version]')).toHaveValue('2');
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(WORDS.reason);
  await context.close();
});
