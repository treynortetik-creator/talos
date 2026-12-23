import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PAGE, PR, expect, setState, someoneElseSaves, test, violations, writes } from './helpers.ts';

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

