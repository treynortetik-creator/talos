import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, expect, expireSession, pageNow, setState, someoneElseSaves, test, writes } from './helpers.ts';
import { PUBLIC } from '../../playwright.config.ts';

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

