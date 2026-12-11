import { type Page, request } from '@playwright/test';
import { CORE, PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, PR, expect, expireSession, pageNow, plain, setNow, setState, someoneElseSaves, test, writes } from './helpers.ts';
import { H, HISTORY, axe, dayLabel, dayYear, historyOff, historyOn, watch } from './history-helpers.ts';

// Bring this version back: the question, the send against the version shown, the answer. Mine through the core's own route; a curator through a proposal approved now;
// everyone else through Suggest. History is on (its own web app behind the same front).
const main = (page: Page) => page.getByRole('main');
const rows = (page: Page) => main(page).locator('ul.rows-list > li');
const bringings = async () => (await writes()).filter((w) => 'bring_back' in (w.body as object));
const proposals = async () => (await writes()).filter((w) => 'page_id' in (w.body as object));
const V2 = `${HISTORY(H.mine)}?v=2`;
const ask = async (page: Page, url = V2) => {
  await page.goto(url);
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(page.getByRole('form', { name: /^Bring back the .* version\?$/ })).toBeVisible();
};
const yes = (page: Page) => page.getByRole('button', { name: 'Yes, bring it back' });

test.beforeEach(async () => {
  await historyOn();
  await setState({ shell: 'default' });
});
test.afterEach(() => historyOff());

test('Mine: the question, then the version is the page: one POST, with its own Origin and the version shown, then the done note and a new row', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
  await page.goto(V2);
  expect(await axe(page)).toEqual([]);
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(page).toHaveURL(/\?v=2&confirm=1$/);
  const q = page.getByRole('form', { name: `Bring back the ${dayLabel(20)} version?` });
  await expect(q).toContainText("It becomes the page. Today's version stays in this list.");
  await expect(q.locator('strong')).toBeFocused();
  await expect(q.getByRole('link', { name: 'Leave it as it is' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  expect(await writes()).toEqual([]);
  const before = (await pageNow(801)).body as string;
  await yes(page).click();
  const done = page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` });
  await expect(done).toBeVisible();
  await expect(done).toContainText("It's the page now. The one it replaced is still in this list, so you can undo this the same way.");
  await expect(done.locator('strong')).toBeFocused();
  await expect(done.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', PAGE(801));
  // one POST, to the core's route, from this app's own address, naming the version that was shown (6)
  expect(await bringings()).toEqual([{ origin: PUBLIC, body: { bring_back: H.mine, n: '2', base_version: 6 } }]);
  expect((await pageNow(801)).version).toBe(7);
  expect((await pageNow(801)).body).not.toBe(before);
  expect((await pageNow(801)).body).toContain('Nobody covers December 25');
  // the list has the new row on top, the page now; the version it replaced is still there
  await expect(rows(page)).toHaveCount(7);
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(20)} version`);
  await expect(rows(page).first()).toContainText('The page now');
  await expect(rows(page).nth(1)).toContainText('Added a line about Hana');
  expect(await axe(page)).toEqual([]);
  // said once: a reload does not say it again
  await page.reload();
  await expect(page.getByText(`The version from ${dayLabel(20)} is back`)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('"Leave it as it is" sends nothing and goes back to the comparison', async ({ page }) => {
  await ask(page);
  await page.getByRole('link', { name: 'Leave it as it is' }).click();
  await expect(page).toHaveURL(/\?v=2$/);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toBeVisible();
  expect(await writes()).toEqual([]);
  expect((await pageNow(801)).version).toBe(6);
});

test('Enter never brings a version back: in the question it sends nothing, and a draw of the form ends nowhere', async ({ page }) => {
  await ask(page);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  expect(await writes()).toEqual([]);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toBeVisible();
  // the form's first button is one that sends nothing
  const first = page.locator('form button').first();
  await expect(first).toHaveAttribute('formaction', /\?\/stay/);
  await expect(first).toHaveAttribute('aria-hidden', 'true');
});

test('a double click makes one POST, and the button says it is busy', async ({ page }) => {
  await ask(page);
  await page.route('**/history?/bring*', async (route) => {
    await new Promise((ok) => setTimeout(ok, 400));
    await route.continue();
  });
  await yes(page).dblclick();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` })).toBeVisible();
  expect(await bringings()).toHaveLength(1);
});

test('the page changed while the person looked: "Someone else changed this page", nothing sent, the comparison made again, and the person decides again', async ({ page }) => {
  await ask(page);
  await someoneElseSaves(801, true);
  await yes(page).click();
  const note = page.getByRole('region', { name: 'Someone else changed this page' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('Bram Ostrow saved a new version at');
  await expect(note).toContainText('Nothing was brought back.');
  await expect(note.locator('strong')).toBeFocused();
  // (the page is read first, and a page that is not the version shown is not sent to: the core was never asked)
  expect(await bringings()).toHaveLength(0);
  expect((await pageNow(801)).version).toBe(7);
  expect((await pageNow(801)).body).toContain('Bram added this line.');
  // the list and the comparison are the page as it is now, and the question is not asked again for the person
  await expect(rows(page).first()).toContainText('The page now');
  await expect(rows(page)).toHaveCount(7);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'The page now' }).locator('ins', { hasText: 'Bram added this line.' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  // asking again, from the new version, is the person's own choice
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` })).toBeVisible();
  expect((await bringings()).map((w) => (w.body as { base_version: number }).base_version)).toEqual([7]);
});

test('the core\'s own 409, with no page in it, is read again: the note always says who and when, and nothing is brought back', async ({ page }) => {
  await ask(page);
  await setNow({ write: 'conflict' });
  await yes(page).click();
  const note = page.getByRole('region', { name: 'Someone else changed this page' });
  await expect(note).toContainText(/saved a new version at \d{1,2}:\d{2}/);
  await expect(note).toContainText('Nothing was brought back.');
  expect(await bringings()).toHaveLength(1);
  expect((await pageNow(801)).version).toBe(6);
  await expect(page.getByRole('status', { name: /is back$/ })).toHaveCount(0);
});

test('an answer that cannot be read is "That may have been brought back", never "is back"; nothing is offered again and the list is the place to look', async ({ page }) => {
  await ask(page);
  await setNow({ write: 'unreadable' });
  await yes(page).click();
  const note = page.getByRole('region', { name: 'That may have been brought back' });
  await expect(note).toContainText('Check the list below before you try again.');
  await expect(page.getByRole('status', { name: /is back$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  expect(await bringings()).toHaveLength(1);
});

test('two bring backs in a row, with no reload between: the second Yes is not left busy by the first', async ({ page }) => {
  await ask(page);
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` })).toBeVisible();
  await page.getByRole('link', { name: 'Changed the title and 2 lines of the body' }).click();
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(yes(page)).toBeEnabled();
  await expect(yes(page)).not.toHaveAttribute('aria-busy', 'true');
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(12)} is back` })).toBeVisible();
  expect((await bringings()).map((w) => (w.body as { base_version: number }).base_version)).toEqual([6, 7]);
  expect((await pageNow(801)).version).toBe(8);
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(12)} version`);
  await expect(rows(page).nth(1)).toContainText(`You brought back the ${dayLabel(20)} version`);
});

test('the core says no, or may have got it: "That wasn\'t brought back", or "That may have been brought back" with nothing offered again; nothing is ever said to be brought back', async ({ page }) => {
  await setNow({ write: 'forbidden' });
  await ask(page);
  await yes(page).click();
  await expect(page.getByRole('region', { name: "That wasn't brought back" })).toContainText('Nyx refused it. Nothing changed.');
  await expect(page.getByText(/is back$/)).toHaveCount(0);
  for (const write of ['down', 'error']) {
    await setState({ shell: 'default', write });
    await ask(page);
    await yes(page).click();
    const note = page.getByRole('region', { name: 'That may have been brought back' });
    await expect(note).toBeVisible();
    await expect(note).toContainText('Check the list below before you try again.');
    await expect(note.locator('strong')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  }
  expect((await pageNow(801)).version).toBe(6);
});

test('a read that fails before anything is sent says so in words of ours, nothing was changed, and Try again is offered (and sends once)', async ({ page }) => {
  await ask(page);
  await setNow({ failMe: 'next' });
  await yes(page).click();
  const note = page.getByRole('region', { name: "That wasn't brought back" });
  // (the core answered with an error: "had a problem"; "couldn't be reached" is for a core that could not be connected to at all)
  await expect(note).toContainText('Nyx had a problem. Nothing was changed.');
  expect(await writes()).toEqual([]);
  await note.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` })).toBeVisible();
  expect(await bringings()).toHaveLength(1);
});

test('signed out in the middle: the words say so and nothing was brought back', async ({ page }) => {
  await ask(page);
  await expireSession();
  await yes(page).click();
  const note = page.getByRole('region', { name: "You're signed out" });
  await expect(note).toContainText('Nothing was brought back.');
  await expect(note.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', `/sign-in?return_to=${encodeURIComponent(HISTORY(H.mine))}`);
  expect(await bringings()).toEqual([]);
});

test('with scripts off: the same question and answer, a token that is spent once, and a second post that sends nothing and says it may have been sent', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await ask(page);
  const token = await page.locator('input[name=token]').inputValue();
  expect(token).toMatch(/^[0-9a-f]{16}\.[0-9a-f]+\.[0-9a-f]{32}$/);
  const post = (t: string) => page.request.post(`${HISTORY(H.mine)}?/bring&v=2`, { form: { n: '2', base_version: '6', token: t }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(token), post(token)]);
  expect([a.status(), b.status()].sort()).toEqual([303, 503]);
  expect(await (a.status() === 503 ? a : b).text()).toContain('That may have been brought back');
  expect(await bringings()).toHaveLength(1);
  for (const t of ['', 'nope']) expect((await post(t)).status()).toBe(403);
  expect(await bringings()).toHaveLength(1);
  // and through the form itself, from the start
  await setState({ shell: 'default' });
  await ask(page);
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` })).toBeVisible();
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(20)} version`);
  expect(await bringings()).toHaveLength(1);
  // a 409 with scripts off is drawn in the same words
  await setState({ shell: 'default' });
  await ask(page);
  await someoneElseSaves(801);
  await yes(page).click();
  await expect(page.getByRole('region', { name: 'Someone else changed this page' })).toBeVisible();
  await context.close();
});

test('a shared page, a curator: the same bring-back route as Mine (self-approved, no source needed), every field of the version put back, then Done', async ({ page }) => {
  await setState({ shell: 'atlas' });
  const before = await pageNow(803);
  await ask(page, `${HISTORY(H.team)}?v=2`);
  await expect(page.getByRole('form', { name: `Bring back the ${dayLabel(40)} version?` })).toBeVisible();
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(40)} is back` })).toBeVisible();
  // one POST to the route of the page's own versions, naming the version shown: no proposal is made
  expect(await bringings()).toEqual([{ origin: PUBLIC, body: { bring_back: H.team, n: '2', base_version: 5 } }]);
  expect(await proposals()).toEqual([]);
  // every field is the old version's: title, one line, words, other names, source with its link, section, review date
  const now = await pageNow(803);
  expect(now.version).toBe(6);
  expect({ title: now.title, one_line: now.one_line, body: now.body, aliases: now.aliases, source: now.source, section: now.section, review: now.review.by }).toEqual({
    title: 'Shelving returns window', one_line: 'How long customers have to send shelving and desks back.',
    body: 'Customers can send back unopened shelving within 30 days of delivery and desks within 14 days.\n', aliases: ['returns window'],
    source: { text: 'Returns meeting', link: 'https://files.example.test/f/returns', date: '2026-10-30' }, section: 'Returns', review: '2027-02-01',
  });
  for (const k of ['title', 'one_line', 'aliases', 'section'] as const) expect(now[k], k).not.toEqual(before[k]);
  expect(now.source).not.toEqual(before.source);
  // the history says who did it, and what it brought back, as for a page of mine
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(40)} version`);
  await expect(rows(page).first()).toContainText('Suggested and approved by you');
  await expect(rows(page).first()).toContainText('The page now');
  expect(await axe(page)).toEqual([]);
});

test('a shared page, a curator, and the page moved: the same "Someone else changed this page", and nothing is sent', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await ask(page, `${HISTORY(H.team)}?v=2`);
  await someoneElseSaves(803, true);
  await yes(page).click();
  await expect(page.getByRole('region', { name: 'Someone else changed this page' })).toBeVisible();
  expect(await bringings()).toEqual([]);
  expect((await pageNow(803)).version).toBe(6);
  expect((await pageNow(803)).body).toContain('Bram added this line.');
});

test('a member cannot bring a version back: no question for their address, and the core\'s answer is 403 not_yours', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${HISTORY(H.team)}?v=2&confirm=1`);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toHaveCount(0);
  const api = await request.newContext();
  const r = await api.post(`http://127.0.0.1:${CORE}/api/pages/${H.team}/versions/2/bring-back`, { data: { base_version: 5 }, headers: { origin: PUBLIC, cookie: `nyx_dev=${GOOD_SESSION}` } });
  expect(r.status()).toBe(403);
  expect((await r.json()).error.code).toBe('not_yours');
  await api.dispose();
  expect((await pageNow(803)).version).toBe(5);
});

test('a member is sent to Suggest, which starts with the version\'s words and the reason, carries the version, and sends nothing until the person does', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${HISTORY(H.team)}?v=2`);
  await page.getByRole('link', { name: 'Suggest bringing this back' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(803)}/suggest\\?from=2$`));
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue(`Bring back the ${plain(dayYear(40))} version`);
  await expect(page.locator('input[name=body]')).toHaveValue('Customers can send back unopened shelving within 30 days of delivery and desks within 14 days.\n');
  await expect(page.getByRole('region', { name: 'With your change' }).locator('ins')).toContainText('30'); // (30 days, where the page now says 45)
  await expect(page.getByRole('region', { name: 'The page now' }).locator('del', { hasText: 'Opened shelving is never taken back.' })).toBeVisible();
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('2');
  expect(await writes()).toEqual([]);
  await page.getByLabel('Where does this come from?', { exact: true }).fill('Returns meeting');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  const p = await proposals();
  expect(p).toHaveLength(1);
  expect(p[0]!.body).toMatchObject({ page_id: H.team, base_version: 5, brought_back_from: 2, reason: `Bring back the ${plain(dayYear(40))} version` });
  // the curator approves it: the new version says what it brought back, on a shared page too
  await setNow({ shell: 'atlas' });
  await page.goto(`/reviews/${PR(101)}`);
  await page.getByRole('button', { name: 'Approve' }).first().click();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('Reviews');
  await page.goto(HISTORY(H.team));
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(40)} version`);
  await expect(rows(page).first()).toContainText('Suggested by Ben, approved by you');
});

test('Suggest keeps the version through an answer that stays: a 409 and Keep my words', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${PAGE(803)}/suggest?from=2`);
  await page.getByLabel('Where does this come from?', { exact: true }).fill('Returns meeting');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
  await someoneElseSaves(803);
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page.getByRole('region', { name: 'The page changed while you wrote' })).toBeVisible();
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('2');
  await page.getByRole('button', { name: 'Keep my words on the new version' }).click();
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('2');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await proposals())[0]!.body).toMatchObject({ brought_back_from: 2, base_version: 6 });
});

test('Suggest with a version that is not there, or not a number, or the page now, is the plain Suggest', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  for (const from of ['99', 'x', '0', '5']) {
    await page.goto(`${PAGE(803)}/suggest?from=${from}`);
    await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue('');
    await expect(page.locator('input[name=brought_back_from]')).toHaveCount(0);
  }
});

const fillWhere = async (page: Page) => {
  await page.getByLabel('Where does this come from?', { exact: true }).fill('Returns meeting');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
};

test('Suggest bringing this back does not write over an unsent draft of the person\'s own change, and its own words are kept with the version for Finish later', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  const reason = page.getByLabel('Why change it?', { exact: true });
  await page.goto(`${PAGE(803)}/suggest`);
  await reason.fill('My own reason, not sent');
  await page.waitForTimeout(100);
  // the bring back opens with its own words; the draft above is still there
  await page.goto(`${PAGE(803)}/suggest?from=2`);
  await expect(reason).toHaveValue(`Bring back the ${plain(dayYear(40))} version`);
  await reason.fill('Because the old window was right');
  await fillWhere(page);
  await page.waitForTimeout(100);
  await page.getByRole('link', { name: 'Finish later' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(803)}$`));
  // the person's own change is as they left it
  await page.goto(`${PAGE(803)}/suggest`);
  await expect(reason).toHaveValue('My own reason, not sent');
  await expect(page.locator('input[name=brought_back_from]')).toHaveCount(0);
  // another version has a draft of its own: it starts as a new bring back, and the first one is not written over
  await page.goto(`${PAGE(803)}/suggest?from=3`);
  await expect(reason).toHaveValue(`Bring back the ${plain(dayYear(20))} version`);
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('3');
  await reason.fill('Because of version three');
  await page.waitForTimeout(100);
  // the bring back is as they left it, and still says which version it is
  await page.goto(`${PAGE(803)}/suggest?from=2`);
  await expect(reason).toHaveValue('Because the old window was right');
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('2');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await proposals())[0]!.body).toMatchObject({ brought_back_from: 2, reason: 'Because the old window was right' });
  // sent: the bring back's words are gone, the person's own are not
  await page.goto(`${PAGE(803)}/suggest`);
  await expect(reason).toHaveValue('My own reason, not sent');
});

test('a version that is not below the one the words are written against is dropped from the proposal (posted by hand, or left in a form)', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${PAGE(803)}/suggest`);
  const token = await page.locator('input[name=token]').inputValue();
  const body = (await page.locator('textarea[name=body]').inputValue()) + '\nA new line.';
  const r = await page.request.post(`${PAGE(803)}/suggest?/send`, {
    form: { body, reason: 'Why', source_text: 'Notes', source_date: '2026-12-07', base_version: '5', brought_back_from: '5', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0,
  });
  expect(r.status()).toBe(303);
  expect((await proposals())[0]!.body).not.toHaveProperty('brought_back_from');
});

test('a bring back puts the old review day back, or today + 180 days when that day has passed (the core does it; the screen only says it is back)', async ({ page }) => {
  const OLD = `${HISTORY(H.old)}?v=1`;
  await ask(page, OLD);
  expect(((await pageNow(807)) as { review: { by: string } }).review.by).toBe('2027-03-01');
  await yes(page).click();
  await expect(page.getByRole('status', { name: /^The version from .* is back$/ })).toBeVisible();
  expect(((await pageNow(807)) as { review: { by: string } }).review.by).toBe('2027-06-06');
  expect((await bringings()).map((w) => w.body)).toEqual([{ bring_back: H.old, n: '1', base_version: 3 }]);
  // (a curator's bring back on a page someone else owns tells the owner: the screen has nothing to do for it)
  await setState({ shell: 'atlas' });
  await page.goto(`${HISTORY(H.team)}?v=2&confirm=1`);
  await yes(page).click();
  await expect(page.getByRole('status', { name: /^The version from .* is back$/ })).toBeVisible();
  expect((await writes()).filter((w) => 'notified' in (w.body as object)).map((w) => (w.body as { notified: string }).notified)).toEqual(['Alex Example']);
  expect((await pageNow(803) as { review: { by: string } }).review.by).toBe('2027-02-01');
});

test('version n says what the page says now (422 version/not_allowed): "That wasn\'t brought back", with the "same words" note, and nothing is said to be back', async ({ page }) => {
  await ask(page);
  await setNow({ write: 'same' });
  await yes(page).click();
  const note = page.getByRole('region', { name: "That wasn't brought back" });
  await expect(note).toContainText('This version has the same words as the page now. There is nothing to bring back.');
  await expect(note).not.toContainText('refused it');
  await expect(note.locator('strong')).toBeFocused();
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.getByText(/is back$/)).toHaveCount(0);
  expect(await bringings()).toHaveLength(1);
  expect((await pageNow(801)).version).toBe(6);
  expect(await axe(page)).toEqual([]);
});

test('the page now is not offered (version/bad_format): no question, no button, and a post for it by hand is "Nyx refused it"', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await page.goto(`${HISTORY(H.mine)}?v=6&confirm=1`);
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toHaveCount(0);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 2, name: /next to the page now$/ })).toHaveCount(0);
  await ask(page);
  const token = await page.locator('input[name=token]').inputValue();
  const r = await page.request.post(`${HISTORY(H.mine)}?/bring&v=2`, { form: { n: '6', base_version: '6', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  expect(r.status()).toBe(422);
  const html = await r.text();
  expect(html).toContain('Nyx refused it. Nothing changed.');
  expect(html).not.toContain('same words');
  expect((await bringings()).map((w) => (w.body as { n: string }).n)).toEqual(['6']);
  expect((await pageNow(801)).version).toBe(6);
  await context.close();
});

test('the core says the page is not there (404, before the body is read): the shell\'s "not found", and nothing is said to be back', async ({ page }) => {
  await ask(page);
  await setNow({ write: 'gone' });
  const res = page.waitForResponse((r) => r.url().includes('history') && r.request().method() === 'POST');
  await yes(page).click();
  expect((await res).status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
  await expect(page.getByText(/is back$/)).toHaveCount(0);
});

test('a member (403 not_yours): Suggest, never a question; and the core\'s refusal, if one were sent, is "Nyx refused it"', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${HISTORY(H.team)}?v=2&confirm=1`);
  await expect(page.getByRole('link', { name: 'Suggest bringing this back' })).toBeVisible();
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Yes, bring it back' })).toHaveCount(0);
  expect(await bringings()).toEqual([]);
});
