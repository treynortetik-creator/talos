import AxeBuilder from '@axe-core/playwright';
import { type Page, request } from '@playwright/test';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, expect, expireSession, noSideways, pageNow, setState, someoneElseSaves, test, writes } from './helpers.ts';
import { CORE, PUBLIC } from '../../playwright.config.ts';

test.beforeEach(() => setState());
const EDIT = (n: number): string => `${PAGE(n)}/edit`;
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true });
/** The editor with its script running (a field filled before that would be overwritten when the draft is read back). */
async function open(page: Page, n = 1): Promise<void> {
  await page.goto(EDIT(n));
  await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
}
const draftKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));
const WHAT_SAVED = /\/page\/0{8}-0000-4000-8000-0{11}1$/; // (the page itself: the note comes from a cookie, not from the address)

test('the editor: the words, the six fields with their hints, the buttons, the page as it is', async ({ page }) => {
  await open(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit this page');
  await expect(main(page)).toContainText('Mine, only you can see this. Your Claude reads the new version as soon as you save.');
  await expect(field(page, 'Title')).toHaveValue('Phone cover over the break');
  await expect(field(page, 'One line')).toHaveValue(/^Who answers the phones/);
  await expect(field(page, 'The page')).toHaveValue(/^Phones stay open/);
  await expect(field(page, 'Source')).toHaveValue('Chat with Lucinda Varga');
  await expect(field(page, 'Source date')).toHaveValue('2026-12-07');
  await expect(field(page, 'Review by')).toHaveValue('2027-01-04');
  for (const hint of ['What the page is for, in one sentence.', 'Where this comes from.', 'When the source was written.', "We'll ask you to check it then."]) await expect(main(page)).toContainText(hint);
  await expect(field(page, 'One line')).toHaveAccessibleDescription('What the page is for, in one sentence.');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Discard changes' })).toBeVisible();
  await expect(main(page)).not.toContainText('Not saved yet');
  expect(await axe(page)).toEqual([]);
});

test('a page with no source and no review date opens with those fields empty', async ({ page }) => {
  await open(page, 6);
  for (const f of ['Source', 'Source date', 'Review by']) await expect(field(page, f)).toHaveValue('');
});

test('a source with a name and no date opens with the name and an empty date', async ({ page }) => {
  await open(page, 20);
  await expect(field(page, 'Source')).toHaveValue('Chat with the dispatch group');
  await expect(field(page, 'Source date')).toHaveValue('');
  await expect(field(page, 'Review by')).toHaveValue('2027-01-04');
});

test('typing says "Not saved yet", keeps a draft on this device, and the draft comes back after a reload', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('A new title');
  await field(page, 'The page').fill('New words of mine.');
  await expect(main(page)).toContainText('Not saved yet. Your draft is kept on this device as you type.');
  expect(await draftKeys(page)).toHaveLength(1);
  expect((await draftKeys(page))[0]).toContain('00000000-0000-4000-8000-000000000001');
  await page.reload();
  await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
  await expect(field(page, 'Title')).toHaveValue('A new title');
  await expect(field(page, 'The page')).toHaveValue('New words of mine.');
  await expect(main(page)).toContainText('Not saved yet.');
  // nothing was sent to the core by typing
  expect(await writes()).toEqual([]);
  expect((await pageNow(1)).title).toBe('Phone cover over the break');
});

test('putting the words back the way they were clears the draft (nothing is left to keep)', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Changed');
  expect(await draftKeys(page)).toHaveLength(1);
  await field(page, 'Title').fill('Phone cover over the break');
  expect(await draftKeys(page)).toHaveLength(0);
  await expect(main(page)).not.toContainText('Not saved yet');
});

test('the draft belongs to the person: another person on this device does not get it', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Ana was here');
  expect(await draftKeys(page)).toHaveLength(1);
  await setState({ shell: 'second' });
  await open(page);
  await expect(field(page, 'Title')).toHaveValue('Phone cover over the break');
  await expect(main(page)).not.toContainText('Not saved yet');
});

test('Save sends the version it started from and its own Origin, then opens the page in its Saved state; the draft is gone', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Phone cover, final');
  await field(page, 'Review by').fill('2027-02-01');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover, final');
  const note = page.getByRole('status').filter({ hasText: 'Saved at' });
  await expect(note).toContainText('Saved at 9:41 AM');
  await expect(note).toContainText('Your Claude reads this version from now on. The old one is in History.');
  await expect(page.locator('#saved-h')).toBeFocused();
  expect(await draftKeys(page)).toEqual([]);
  const w = await writes();
  expect(w).toHaveLength(1);
  expect(w[0]!.origin).toBe(PUBLIC);
  expect(w[0]!.body).toMatchObject({ base_version: 3, title: 'Phone cover, final', source: { text: 'Chat with Lucinda Varga', link: 'https://chat.example.test/c/9', date: '2026-12-07' }, review_by: '2027-02-01' });
  expect(Object.keys(w[0]!.body as object).sort()).toEqual(['base_version', 'body', 'one_line', 'review_by', 'source', 'title']);
  expect(await axe(page)).toEqual([]);
});

test('Save with nothing changed goes to the page without a "Saved at" (no new version was made)', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByText('Saved at')).toHaveCount(0);
});

test('keyboard only: type, Tab to Save, Enter: saved, and the focus is on the saved note', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Safari moves Tab to buttons and links only when the person turns that on');
  await open(page);
  await field(page, 'Title').focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Typed by keyboard');
  for (let i = 0; i < 30; i++) {
    if (await page.getByRole('button', { name: 'Save', exact: true }).evaluate((e) => e === document.activeElement)) break;
    await page.keyboard.press('Tab');
  }
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeFocused();
  expect(await page.getByRole('button', { name: 'Save', exact: true }).evaluate((e) => getComputedStyle(e).outlineWidth)).toBe('3px');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(WHAT_SAVED);
  await expect(page.locator('#saved-h')).toBeFocused();
});

test('a save that fails keeps every word, says so, and "Try saving again" saves it', async ({ page }) => {
  await setState({ write: 'down' });
  await open(page);
  await field(page, 'Title').fill('My words');
  await field(page, 'The page').fill('Body I wrote.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const failed = page.getByRole('region', { name: "That didn't save" });
  await expect(page.locator('#failed-h')).toBeFocused();
  await expect(failed).toContainText("Nyx couldn't be reached. Your words are still in the box below, and nothing was lost.");
  await expect(failed).not.toContainText('secret');
  await expect(field(page, 'Title')).toHaveValue('My words');
  await expect(field(page, 'The page')).toHaveValue('Body I wrote.');
  expect(await draftKeys(page)).toHaveLength(1);
  expect(await axe(page)).toEqual([]);
  await setState({ write: 'ok' });
  // (setState restarts the mock: the page is the fixture again, at version 3)
  await field(page, 'Title').fill('My words');
  await page.getByRole('button', { name: 'Try saving again' }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  expect((await pageNow(1)).title).toBe('My words');
  expect(await draftKeys(page)).toEqual([]);
});

test('a refused field says what to add, in place of its hint, and the other words stay', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('   ');
  await field(page, 'The page').fill('Words that stay.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(field(page, 'Title')).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page, 'Title')).toHaveAccessibleDescription('Add a title.');
  await expect(field(page, 'Title')).toBeFocused();
  await expect(field(page, 'The page')).toHaveValue('Words that stay.');
  await expect(main(page)).not.toContainText('secret detail');
  expect(await axe(page)).toEqual([]);
});

test('Discard asks first: it names what changed and since when; "Keep editing" goes back to the words', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Something else');
  await field(page, 'The page').fill('Something else again.');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  const heading = page.getByRole('heading', { name: 'Discard your changes?' });
  await expect(heading).toBeFocused();
  await expect(main(page)).toContainText(/The changes to the title and the page since\s\d{1,2}:\d{2}\s(AM|PM) will be gone\. The saved page stays as it is\./);
  expect(await axe(page)).toEqual([]);
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toHaveCount(0);
  await expect(field(page, 'Title')).toHaveValue('Something else');
  await expect(page.getByRole('button', { name: 'Discard changes' })).toBeFocused();
  expect(await draftKeys(page)).toHaveLength(1);
});

test('Discard, then "Discard changes": the saved page opens as it was, the draft is gone, nothing was written, the focus is on the title', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Something else');
  await page.getByRole('button', { name: 'Discard changes' }).first().click();
  await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeFocused();
  await page.getByRole('button', { name: 'Discard changes' }).last().click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover over the break');
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  expect(await draftKeys(page)).toEqual([]);
  expect(await writes()).toEqual([]);
  // opening the editor again starts from the saved page
  await open(page);
  await expect(field(page, 'Title')).toHaveValue('Phone cover over the break');
});

test('Discard with nothing changed has nothing to lose: it goes straight to the page', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toHaveCount(0);
});

async function conflict(page: Page): Promise<void> {
  await open(page);
  await someoneElseSaves(1);
  await field(page, 'Title').fill('My title');
  await field(page, 'The page').fill('What I wrote.');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Someone else changed this page');
}

test('a 409 opens the Conflict screen: who, when, both versions, the three choices; nothing was saved and the draft is kept', async ({ page }) => {
  await conflict(page);
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
  await expect(main(page)).toContainText('Bram Ostrow saved a new version at Nov 20, 9:30 AM, while you were editing. Nothing you wrote is lost. Pick what to keep.');
  await expect(main(page)).toContainText('Saved at Nov 20, 9:30 AM by Bram Ostrow');
  await expect(main(page)).toContainText('Bram added this line.');
  await expect(main(page)).toContainText('What you wrote');
  await expect(main(page)).toContainText('What I wrote.');
  for (const b of ['Put both in the page', 'Keep what I wrote', 'Keep the saved one']) await expect(page.getByRole('button', { name: b })).toBeVisible();
  await expect(main(page)).toContainText('Whatever you pick, the other version stays in History.');
  expect(await draftKeys(page)).toHaveLength(1);
  expect((await pageNow(1)).title).toBe('Phone cover over the break');
  expect(await axe(page)).toEqual([]);
});

test('Conflict: "Keep what I wrote" saves my words over the newer version, and opens the page saved', async ({ page }) => {
  await conflict(page);
  await page.getByRole('button', { name: 'Keep what I wrote' }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  expect((await pageNow(1)).title).toBe('My title');
  expect((await pageNow(1)).body).toBe('What I wrote.');
  expect((await pageNow(1)).version).toBe(5);
  expect((await writes()).at(-1)!.body).toMatchObject({ base_version: 4 });
  expect(await draftKeys(page)).toEqual([]);
});

test('Conflict: "Keep the saved one" asks first (it would throw my words away); only after the question is the draft cleared and the page opened', async ({ page }) => {
  await conflict(page);
  const before = (await writes()).length;
  await page.getByRole('button', { name: 'Keep the saved one' }).click();
  await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeFocused();
  expect(await draftKeys(page)).toHaveLength(1);
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect(field(page, 'Title')).toHaveValue('My title');
  expect(await draftKeys(page)).toHaveLength(1);
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await page.getByRole('button', { name: 'Discard changes' }).last().click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(main(page)).toContainText('Bram added this line.');
  expect((await writes()).length).toBe(before);
  expect(await draftKeys(page)).toEqual([]);
});

test('Conflict: a version saved earlier today shows only the time', async ({ page }) => {
  await open(page);
  await someoneElseSaves(1, true);
  await field(page, 'Title').fill('My title');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Someone else changed this page');
  await expect(main(page)).toContainText(/Saved at \d{1,2}:\d{2}\s(AM|PM) by Bram Ostrow/);
});

test('a draft on version 3, then someone saves version 4, then a reload and Save: the Conflict screen, with my words still there', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Drafted on three');
  expect(await draftKeys(page)).toHaveLength(1);
  await someoneElseSaves(1);
  await page.reload();
  await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
  await expect(field(page, 'Title')).toHaveValue('Drafted on three');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Someone else changed this page');
  expect((await writes()).at(-1)!.body).toMatchObject({ base_version: 3 });
  await expect(main(page)).toContainText('Drafted on three');
  expect((await pageNow(1)).version).toBe(4);
});

test('Conflict: "Put both in the page" opens the editor with both passages, and does not save by itself', async ({ page }) => {
  await conflict(page);
  const before = (await writes()).length;
  await page.getByRole('button', { name: 'Put both in the page' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit this page');
  await expect(field(page, 'The page')).toHaveValue(/Bram added this line\.\n\nWhat I wrote\.$/);
  await expect(field(page, 'Title')).toHaveValue('My title');
  expect((await writes()).length).toBe(before);
  expect((await pageNow(1)).version).toBe(4);
  expect(await draftKeys(page)).toHaveLength(1);
  // the person decides: saving now sends the version that is current
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  expect((await writes()).at(-1)!.body).toMatchObject({ base_version: 4 });
  expect((await pageNow(1)).body).toMatch(/Bram added this line\.\n\nWhat I wrote\.$/);
});

test('a page that is not mine to edit goes back to the page; one that is not there is the 404 words', async ({ page }) => {
  await page.goto(EDIT(2));
  await expect(page).toHaveURL(new RegExp(`${PAGE(2)}$`));
  const res = (await page.goto(EDIT(9)))!;
  expect(res.status()).toBe(404);
  await expect(main(page)).toHaveText("There's no page here");
  expect((await page.goto('/page/not-an-id/edit'))!.status()).toBe(404);
});

test('the editor works at 320 wide with no sideways scroll, and the buttons are full width on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await open(page);
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
  const save = (await page.getByRole('button', { name: 'Save', exact: true }).boundingBox())!;
  const fieldBox = (await field(page, 'Title').boundingBox())!;
  expect(save.width).toBeGreaterThan(fieldBox.width - 4);
  expect(save.height).toBeGreaterThanOrEqual(44);
  expect(fieldBox.height).toBeGreaterThanOrEqual(48);
  await field(page, 'Title').fill('x'.repeat(200));
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeVisible();
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await someoneElseSaves(1);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Someone else changed this page');
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
  expect(await axe(page)).toEqual([]);
});

test('forced colors: the fields keep a border and the buttons keep theirs', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await open(page);
  for (const el of [field(page, 'Title'), field(page, 'The page'), page.getByRole('button', { name: 'Save', exact: true }), page.getByRole('button', { name: 'Discard changes' })]) {
    const border = await el.evaluate((e) => getComputedStyle(e).borderTopWidth);
    expect(parseFloat(border), 'a border to be seen in forced colors').toBeGreaterThan(0);
  }
  await field(page, 'Title').fill('Changed');
  await expect(main(page)).toContainText('Not saved yet.');
});

test('Source link is its own field under Source, with no hint; a link that is refused says so under that field', async ({ page }) => {
  await open(page);
  await expect(field(page, 'Source link')).toHaveValue('https://chat.example.test/c/9');
  await expect(field(page, 'Source link')).toHaveAttribute('type', 'url');
  await expect(field(page, 'Source link')).toHaveAttribute('autocomplete', 'url');
  await expect(field(page, 'Source link')).not.toHaveAccessibleDescription(/./);
  await field(page, 'Source link').fill('http://not-secure.example.com');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(field(page, 'Source link')).toHaveAttribute('aria-invalid', 'true');
  await expect(field(page, 'Source link')).toHaveAccessibleDescription('Check the link.');
  await expect(field(page, 'Source link')).toBeFocused();
  await expect(field(page, 'Source')).not.toHaveAttribute('aria-invalid', 'true');
  await field(page, 'Source link').fill('https://example.com/new');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  expect((await pageNow(1)).source.link).toBe('https://example.com/new');
});

test('emptying "Review by" clears the date (null); an empty field that was empty sends nothing', async ({ page }) => {
  await open(page);
  await field(page, 'Review by').fill('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  expect((await writes()).at(-1)!.body).toHaveProperty('review_by', null);
  expect((await pageNow(1)).review).toBeNull();
  await expect(page.locator('dl.facts')).not.toContainText('Review by');
  await setState();
  await open(page, 6);
  await field(page, 'Title').fill('Bare, renamed');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(6)}$`));
  expect((await writes()).at(-1)!.body).not.toHaveProperty('review_by');
});

test('a change to the review date alone makes no new version, and is still a save: the page, the Saved note, the draft gone', async ({ page }) => {
  await open(page);
  await field(page, 'Review by').fill('2027-03-01');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  await expect(page.getByRole('status').filter({ hasText: 'Saved at' })).toBeVisible();
  await expect(page.locator('dl.facts')).toContainText('Mar 1, 2027');
  expect((await pageNow(1)).version).toBe(3);
  expect(await draftKeys(page)).toEqual([]);
});

test('an expired session on Save keeps every word and the draft, says so with a way back in, and the draft is there after signing back in', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Typed before it ended');
  await expireSession();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('#signedout-h')).toHaveText("You're signed out");
  await expect(page.locator('#signedout-h')).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`${EDIT(1)}$`));
  const back = page.getByRole('link', { name: 'Sign in' });
  expect(await back.getAttribute('href')).toBe(`/sign-in?return_to=${encodeURIComponent(EDIT(1))}`);
  await expect(field(page, 'Title')).toHaveValue('Typed before it ended');
  expect(await draftKeys(page)).toHaveLength(1);
  await setState(); // signed in again (a new session)
  await open(page);
  await expect(field(page, 'Title')).toHaveValue('Typed before it ended');
  expect(await axe(page)).toEqual([]);
});

test('a 403 on Save is a save that did not happen: the words and the draft stay, with the failed words', async ({ page }) => {
  await setState({ write: 'forbidden' });
  await open(page);
  await field(page, 'Title').fill('Refused words');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('region', { name: "That didn't save" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${EDIT(1)}$`));
  await expect(field(page, 'Title')).toHaveValue('Refused words');
  expect(await draftKeys(page)).toHaveLength(1);
});

test('a browser that cannot reach Nyx: the failed note is drawn here, the editor is not replaced, the words and the draft stay, and trying again works', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Offline words');
  await page.route(/\/edit\?\/save/, (r) => r.abort());
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('region', { name: "That didn't save" })).toContainText("Nyx couldn't be reached. Your words are still in the box below, and nothing was lost.");
  await expect(page.locator('#failed-h')).toBeFocused();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Edit this page');
  await expect(field(page, 'Title')).toHaveValue('Offline words');
  expect(await draftKeys(page)).toHaveLength(1);
  await page.unroute(/\/edit\?\/save/);
  await page.getByRole('button', { name: 'Try saving again' }).click();
  await expect(page).toHaveURL(WHAT_SAVED);
  expect((await pageNow(1)).title).toBe('Offline words');
});

test('a page that is gone when Save is pressed shows the 404 words, not "Nyx couldn\'t be reached" with a button that can never work', async ({ page }) => {
  await open(page);
  await field(page, 'Title').fill('Words for a page that is gone');
  const api = await request.newContext();
  await api.delete(`http://127.0.0.1:${CORE}/api/pages/00000000-0000-4000-8000-000000000001?base_version=3`, { headers: { origin: PUBLIC, cookie: `nyx_dev=${GOOD_SESSION}` } });
  await api.dispose();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(main(page)).toHaveText("There's no page here");
  await expect(page.getByRole('button', { name: 'Try saving again' })).toHaveCount(0);
  await expect(page.getByText("That didn't save")).toHaveCount(0);
});

test.describe('without script', () => {
  test.use({ javaScriptEnabled: false });
  test('Save works as a plain form post, and so does a refused field', async ({ page }) => {
    await page.goto(EDIT(1));
    await field(page, 'Title').fill('');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(field(page, 'Title')).toHaveAttribute('aria-invalid', 'true');
    await field(page, 'Title').fill('Saved with no script');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(WHAT_SAVED);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Saved with no script');
  });
  test('Discard asks, and "Keep editing" and "Discard changes" both work', async ({ page }) => {
    await page.goto(EDIT(1));
    await field(page, 'Title').fill('Gone soon');
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeVisible();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    await expect(field(page, 'Title')).toHaveValue('Gone soon');
    await page.getByRole('button', { name: 'Discard changes' }).click();
    await page.getByRole('button', { name: 'Discard changes' }).last().click();
    await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
    expect((await pageNow(1)).title).toBe('Phone cover over the break');
  });
  test('a conflict shows the three choices, and each one works', async ({ page }) => {
    const toConflict = async () => {
      await setState();
      await page.goto(EDIT(1));
      await someoneElseSaves(1);
      await field(page, 'Title').fill('Mine, no script');
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Someone else changed this page');
    };
    // put both
    await toConflict();
    await page.getByRole('button', { name: 'Put both in the page' }).click();
    await expect(field(page, 'Title')).toHaveValue('Mine, no script');
    await expect(field(page, 'The page')).toHaveValue(/Bram added this line\./);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(WHAT_SAVED);
    // keep what I wrote
    await toConflict();
    await page.getByRole('button', { name: 'Keep what I wrote' }).click();
    await expect(page).toHaveURL(WHAT_SAVED);
    expect((await pageNow(1)).title).toBe('Mine, no script');
    // keep the saved one: asks first
    await toConflict();
    await page.getByRole('button', { name: 'Keep the saved one' }).click();
    await expect(page.getByRole('heading', { name: 'Discard your changes?' })).toBeVisible();
    await page.getByRole('button', { name: 'Discard changes' }).last().click();
    await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
    expect((await pageNow(1)).title).toBe('Phone cover over the break');
  });
  test('an expired session on Save is sent to sign in (no script keeps no draft to lose)', async ({ page }) => {
    await page.goto(EDIT(1));
    await field(page, 'Title').fill('x');
    await expireSession();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page).toHaveURL(/\/sign-in/);
  });
  test('a 403 on Save shows the failed words with the words kept', async ({ page }) => {
    await setState({ write: 'forbidden' });
    await page.goto(EDIT(1));
    await field(page, 'Title').fill('Refused, no script');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('region', { name: "That didn't save" })).toBeVisible();
    await expect(field(page, 'Title')).toHaveValue('Refused, no script');
  });
});
