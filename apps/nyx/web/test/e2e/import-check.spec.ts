// The Import screen, step 2: what WILL happen, before anything is saved. Every block of the check, the list of notes (paged by the core's cursor), the held-back files
// (shown, and released with their secrets blanked), and the three ways out (bring in, cancel, an answer that says no).
import { type Page } from '@playwright/test';
import { expect, importLog, setState, test } from './helpers.ts';
import { toCheck } from './import-helpers.ts';

test.beforeEach(() => setState());

const alert = (page: Page) => page.getByRole('alert');
const held = (page: Page) => page.getByRole('region', { name: 'Held back' });
const bringIn = (page: Page, n = 135) => page.getByRole('button', { name: `Bring in ${n} notes` });

test.describe('held back: it looks like a password or key', () => {
  test('each file with its line and kind in words; a box only where the secret can be taken out', async ({ page }) => {
    await toCheck(page);
    const h = held(page);
    await expect(h).toContainText('These files look like they hold a password or key, so they are held back.');
    await expect(h).toContainText('Each password or key is replaced by "[secret removed on import]".');
    const wifi = h.getByRole('listitem').filter({ hasText: 'Wifi.md' });
    await expect(wifi).toContainText('Line 4: looks like an API key');
    // 191 lines in a row with one reason are one row
    await expect(wifi).toContainText('Lines 9–199: look like passwords (191 lines)');
    await expect(wifi.locator('.spots p')).toHaveCount(2);
    await expect(h.getByRole('listitem').filter({ hasText: 'Keys.md' })).toContainText('Line 3: looks like a private key');
    await expect(h.getByRole('listitem').filter({ hasText: 'Passwords.md' })).toContainText('The file name says it holds a password or key');
    // each box says what will truly be done: a file only its name looked secret for has nothing blanked
    await expect(h.getByRole('checkbox', { name: 'Bring back Passwords.md for checking' , exact: true })).toBeVisible();
    await expect(h.getByRole('checkbox', { name: 'Bring back Wifi.md for checking, with its secrets blanked', exact: true })).toBeVisible();
    const names = h.getByRole('listitem').filter({ hasText: 'Deploy sk-….md' });
    await expect(names).toContainText('The file name itself looks secret. Rename it and import again.');
    await expect(names.getByRole('checkbox')).toHaveCount(0);
    const unread = h.getByRole('listitem').filter({ hasText: 'Latin1.md' });
    await expect(unread).toContainText("Nyx couldn't read this file to take the secrets out. Fix it and import again.");
    await expect(unread.getByRole('checkbox')).toHaveCount(0);
    const stuck = h.getByRole('listitem').filter({ hasText: 'Stuck.md' });
    await expect(stuck).toContainText('Still looks secret after blanking. Fix it and import again.');
    await expect(stuck.getByRole('checkbox')).toHaveCount(0);
    for (const f of ['Wifi.md', 'Keys.md', 'Passwords.md']) await expect(h.getByRole('checkbox', { name: f })).toBeVisible();
    // no value, no text of any line, anywhere on the screen
    await expect(page.locator('body')).not.toContainText(/hunter|sk-[a-z0-9]{6}|BEGIN/);
  });

  test('nothing chosen: a line, and nothing sent', async ({ page }) => {
    await toCheck(page);
    await held(page).getByRole('button', { name: 'Bring back for checking' }).click();
    await expect(alert(page)).toHaveText('Choose at least one file first.');
    expect((await importLog()).writes).toEqual([]);
  });

  test('release two: they join the notes (the headline and the counts move), and the rest stay held back', async ({ page }) => {
    await toCheck(page);
    const h = held(page);
    await h.getByRole('checkbox', { name: 'Wifi.md' }).check();
    await h.getByRole('checkbox', { name: 'Keys.md' }).check();
    await h.getByRole('button', { name: 'Bring back for checking' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Brought back for checking: 2 files.' })).toBeVisible();
    await expect(page.getByText('137 notes to bring in: 122 new, 15 changed. 7 are already in Nyx as they are.')).toBeVisible();
    await expect(h.getByRole('listitem')).toHaveCount(4);
    await expect(h.getByRole('listitem').filter({ hasText: 'Wifi.md' })).toHaveCount(0);
    const w = (await importLog()).writes;
    expect(w.map((x) => x.do)).toEqual(['release']);
    expect([...w[0]!.paths!].sort()).toEqual(['Keys.md', 'Wifi.md']);
  });

  test('the last held-back file brought back: the block goes, and the line about it stays', async ({ page }) => {
    await toCheck(page, 'run=heldonly');
    await expect(page.getByText('Nothing else is ready. The held-back files below can be brought back for checking.')).toBeVisible();
    await expect(page.getByText('Nothing here can come in.')).toHaveCount(0); // something here can still be brought back
    await expect(page.getByRole('button', { name: /^Bring in/ })).toHaveCount(0);
    const h = held(page);
    await h.getByRole('checkbox', { name: 'Wifi.md' }).check();
    await h.getByRole('button', { name: 'Bring back for checking' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Brought back for checking: 1 file.' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Held back' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Bring in 1 note' })).toBeVisible();
    await page.reload();
    await expect(page.getByRole('status').filter({ hasText: 'Brought back for checking: 1 file.' })).toBeVisible();
  });

  test('nothing new or changed, only notes already there: "Every note that can come in is already in Nyx.", and no Bring in', async ({ page }) => {
    await toCheck(page, 'run=allsame');
    await expect(page.getByText('Every note that can come in is already in Nyx.')).toBeVisible();
    await expect(page.getByRole('button', { name: /^Bring in/ })).toHaveCount(0);
    await expect(page.getByText('Nothing here can come in.')).toHaveCount(0);
  });

  test('select all takes every box that can be ticked, and no other', async ({ page }) => {
    await toCheck(page);
    const h = held(page);
    await h.getByRole('checkbox', { name: 'Select all that can come in' }).check();
    await expect(h.getByRole('checkbox', { name: 'Wifi.md' })).toBeChecked();
    await expect(h.getByRole('checkbox', { name: 'Keys.md' })).toBeChecked();
    await expect(h.getByRole('checkbox', { name: 'Passwords.md' })).toBeChecked();
    await h.getByRole('checkbox', { name: 'Select all that can come in' }).uncheck();
    await expect(h.getByRole('checkbox', { name: 'Wifi.md' })).not.toBeChecked();
  });

  test('a release that fails says so, and keeps the boxes ticked', async ({ page }) => {
    await toCheck(page, 'release=fail');
    const h = held(page);
    await h.getByRole('checkbox', { name: 'Wifi.md' }).check();
    await h.getByRole('button', { name: 'Bring back for checking' }).click();
    await expect(alert(page)).toHaveText("That didn't work. Try again.");
    await expect(h.getByRole('checkbox', { name: 'Wifi.md' })).toBeChecked();
    await expect(page.getByText('135 notes to bring in: 120 new, 15 changed. 7 are already in Nyx as they are.')).toBeVisible();
  });
});

test.describe('bringing in, and the ways out', () => {
  test('[Cancel import] goes back to Choose with "Import cancelled. Nothing was saved.", once', async ({ page }) => {
    await toCheck(page);
    await page.getByRole('button', { name: 'Cancel import' }).click();
    await expect(page).toHaveURL(/\/import$/);
    await expect(page.getByRole('status').filter({ hasText: 'Import cancelled.' })).toBeVisible();
    expect((await importLog()).writes.map((w) => w.do)).toEqual(['cancel']);
    await page.reload();
    await expect(page.getByText('Import cancelled.')).toHaveCount(0);
    await expect(page.getByText(/^An import to Mine is waiting/)).toHaveCount(0);
  });

  test('a cancel the core refuses reloads the run, which is where it stands', async ({ page }) => {
    await toCheck(page, 'cancel=not_cancellable');
    await page.getByRole('button', { name: 'Cancel import' }).click();
    await expect(page.getByText('This import was already dealt with. Here is where it stands.')).toBeVisible();
    await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
  });

  test('a check that ran out (409 expired)', async ({ page }) => {
    await toCheck(page, 'commit=expired');
    await bringIn(page).click();
    await expect(page.getByText('This check ran out (after 24 hours). Import again.').first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Import again' })).toHaveAttribute('href', '/import');
  });

  test('an import that already moved on (409 not_previewed) is reloaded as it stands', async ({ page }) => {
    await toCheck(page, 'commit=moved');
    await bringIn(page).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
    await expect(page.getByText('This import was already dealt with. Here is where it stands.')).toBeVisible();
  });

  test('a commit that fails says so, keeps the button, and says a retry is safe', async ({ page }) => {
    await toCheck(page, 'commit=fail');
    await bringIn(page).click();
    await expect(alert(page)).toHaveText("That didn't finish. Try again: notes that already came in are not made twice.");
    await expect(bringIn(page)).toBeEnabled();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Check your notes');
  });

  test('a run that is gone (another tab cancelled it) is told as it is: cancelled', async ({ page }) => {
    const id = await toCheck(page);
    const { setRunState } = await import('./import-helpers.ts');
    await setRunState(id, 'cancelled');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Import cancelled');
    await expect(page.getByText('This import was cancelled.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Import again' })).toHaveAttribute('href', '/import');
  });
});

