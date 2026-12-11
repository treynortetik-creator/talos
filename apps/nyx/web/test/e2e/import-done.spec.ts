// The Import screen, step 3: bringing in (a step that takes a while, asked again by the browser's own timer), done, undo with its two steps, and a run that is over.
import { type Page } from '@playwright/test';
import { coreLog, expect, frozenClock, importLog, noSideways, setState, test } from './helpers.ts';
import { axe, lookIs, openChoose, send, setRunState, toCheck, zip, zipInput } from './import-helpers.ts';

test.beforeEach(() => setState());

const alert = (page: Page) => page.getByRole('alert');
const bringIn = (page: Page) => page.getByRole('button', { name: 'Bring in 135 notes' });

test.describe('done', () => {
  test('what came in, what did not, the links, and the way to where they are', async ({ page }) => {
    await toCheck(page);
    await bringIn(page).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
    await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
    await expect(page).toHaveTitle('Notes brought in · Nyx');
    const steps = page.getByRole('list', { name: 'Import steps' }).getByRole('listitem');
    await expect(steps).toHaveText([/^1\. Choose, done$/, /^2\. Check, done$/, /^3\. Done$/]);
    await expect(steps.nth(2)).toHaveAttribute('aria-current', 'step');
    await expect(page.getByText('Brought in 135 notes: 120 new, 15 updated.')).toBeVisible();
    const rest = page.getByRole('list', { name: 'The rest' }).getByRole('listitem');
    await expect(rest).toHaveText(['7 already the same', '6 not brought in', '6 held back', '298 links found, 9 not found']);
    await expect(page.getByRole('link', { name: 'Go to Mine' })).toHaveAttribute('href', '/');
  });

  test('an import to a team or the company goes to where it is', async ({ page }) => {
    await openChoose(page, 'places=three');
    await page.getByRole('radio', { name: /^Atlas/ }).check();
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await bringIn(page).click();
    await expect(page.getByRole('link', { name: 'Go to Atlas' })).toHaveAttribute('href', '/team');
    await page.goto('/import');
    await page.getByRole('radio', { name: /^Example Co/ }).check();
    await zipInput(page).setInputFiles(zip());
    await send(page).click();
    await bringIn(page).click();
    await expect(page.getByRole('link', { name: 'Go to Example Co' })).toHaveAttribute('href', '/company');
  });

  test('axe clean in both looks, no console error, no sideways scroll at 320, with the undo question open', async ({ page }) => {
    const errors: string[] = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    await toCheck(page);
    await bringIn(page).click();
    await page.getByRole('button', { name: 'Undo this import' }).click();
    await expect(page.getByText(/^Undo puts away/)).toBeVisible();
    for (const look of ['dark', 'light'] as const) {
      await lookIs(page, look);
      expect(await axe(page), look).toEqual([]);
    }
    for (const width of [320, 390, 700, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${width}`).toBeLessThanOrEqual(0);
    }
    expect(errors).toEqual([]);
  });
});

test.describe('a commit that takes a while', () => {
  test('"Bringing in…", then the run is read again on the browser\'s own timer until it is done; no real wait', async ({ page }) => {
    await setState({ imports: 'waiting=1,commit=slow:2' });
    const id = (await importLog()).runs[0]!.id;
    await frozenClock(page);
    await page.goto(`/import/${id}`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: 'Bring in 3 notes' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bringing in your notes');
    await expect(page.getByRole('status').filter({ hasText: 'Bringing in…' })).toBeVisible();
    await expect(page.getByText('This can take a minute.')).toBeVisible();
    const reads = async () => (await coreLog()).filter((l) => l === `GET /api/imports/${id}`).length;
    const before = await reads();
    await page.clock.runFor(1_000);
    expect(await reads()).toBe(before); // nothing until the timer says
    await page.clock.runFor(1_100);
    await expect.poll(reads).toBe(before + 1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bringing in your notes');
    await page.clock.runFor(2_000);
    await expect.poll(reads).toBe(before + 2);
    await page.clock.runFor(2_000);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
    const after = await reads();
    await page.clock.runFor(10_000);
    expect(await reads()).toBe(after); // done: the timer is gone
    await expect(page.getByText('Brought in 3 notes: 3 new.')).toBeVisible();
  });

  test('a commit that takes longer than the web app waits (the answer never arrives): the run is read again, "Bringing in…", then done; not "That didn\'t finish"', async ({ page }) => {
    await setState({ imports: 'waiting=1,commit=drop,polls=1' });
    const id = (await importLog()).runs[0]!.id;
    await frozenClock(page);
    await page.goto(`/import/${id}`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: 'Bring in 3 notes' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bringing in your notes');
    await expect(page.getByText("That didn't finish.")).toHaveCount(0);
    await page.clock.runFor(2_100);
    await page.clock.runFor(2_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
  });

  test('a run that goes back to waiting while it is being written says the commit did not finish, and keeps the button', async ({ page }) => {
    await setState({ imports: 'waiting=1,commit=slow:50' });
    const id = (await importLog()).runs[0]!.id;
    await frozenClock(page);
    await page.goto(`/import/${id}`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: 'Bring in 3 notes' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bringing in your notes');
    await setRunState(id, 'previewed');
    await page.clock.runFor(2_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Check your notes');
    await expect(page.getByRole('alert')).toHaveText("That didn't finish. Try again: notes that already came in are not made twice.");
    await expect(page.getByRole('button', { name: 'Bring in 3 notes' })).toBeEnabled();
  });

  test('axe clean while it works (the timer is the real one: the run says committing for a long while)', async ({ page }) => {
    await setState({ imports: 'waiting=1,commit=slow:500' });
    const id = (await importLog()).runs[0]!.id;
    await page.goto(`/import/${id}`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('button', { name: 'Bring in 3 notes' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Bringing in your notes');
    for (const look of ['dark', 'light'] as const) {
      await lookIs(page, look);
      expect(await axe(page), look).toEqual([]);
    }
  });
});

test.describe('undo', () => {
  test('two steps: the button opens the question with the numbers; [Keep it] closes it and nothing is sent', async ({ page }) => {
    await toCheck(page);
    await bringIn(page).click();
    await expect(page.getByRole('button', { name: 'Undo this import' })).toBeVisible();
    await expect(page.getByText(/^You can undo this until \d{1,2}:\d{2}\u00a0[AP]M (today|tomorrow)\.$/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo import' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo this import' }).click();
    await expect(page.getByText('Undo puts away the 120 new pages and puts back the 15 changed pages as they were. Pages edited since stay. Importing the same folder again brings the put-away pages back.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo import' })).toBeVisible();
    await page.getByRole('link', { name: 'Keep it' }).click();
    await expect(page.getByText(/^Undo puts away/)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Undo this import' })).toBeVisible();
    expect((await importLog()).writes.map((w) => w.do)).toEqual(['commit']);
  });

  test('[Undo import] says what was done, in the core\'s numbers, and its own words about the pages kept; Undo goes away', async ({ page }) => {
    await toCheck(page);
    await bringIn(page).click();
    await page.getByRole('button', { name: 'Undo this import' }).click();
    await page.getByRole('button', { name: 'Undo import' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Undone: the 120 new pages are removed. Import the same notes again to bring them back. The 15 changed pages have their earlier text again.' })).toBeVisible();
    await expect(page.getByText('3 pages kept because they were edited after the import')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Undo this import' })).toHaveCount(0);
    expect((await importLog()).writes.map((w) => w.do)).toEqual(['commit', 'undo']);
  });

  for (const [flag, line] of [
    ['too_late', "It's too late to undo this import. Imports can be undone for 24 hours."],
    ['busy', 'Nyx is busy. Try again in a minute.'],
    ['not_done', "This import isn't finished, so it can't be undone yet."],
    ['fail', "That didn't finish. Reload to see where this import stands, then try again."],
  ] as const) {
    test(`${flag}`, async ({ page }) => {
      await toCheck(page, `undo=${flag}`);
      await bringIn(page).click();
      await page.getByRole('button', { name: 'Undo this import' }).click();
      await page.getByRole('button', { name: 'Undo import' }).click();
      await expect(alert(page)).toHaveText(line);
    });
  }

  test('busy keeps the Undo button, so the same press can be tried again', async ({ page }) => {
    await toCheck(page, 'undo=busy');
    await bringIn(page).click();
    await page.getByRole('button', { name: 'Undo this import' }).click();
    await page.getByRole('button', { name: 'Undo import' }).click();
    await expect(alert(page)).toHaveText('Nyx is busy. Try again in a minute.');
    await expect(page.getByRole('button', { name: 'Undo import' })).toBeVisible();
  });

  test('after a reload an undone import says so, and where its new pages went', async ({ page }) => {
    await toCheck(page);
    await bringIn(page).click();
    await page.getByRole('button', { name: 'Undo this import' }).click();
    await page.getByRole('button', { name: 'Undo import' }).click();
    await expect(page.getByText('Undone: the 120 new pages are removed. Import the same notes again to bring them back. The 15 changed pages have their earlier text again.')).toBeVisible();
    await page.reload();
    await expect(page.getByText(/^This import was undone on [A-Z][a-z]{2}\s\d{1,2},\s\d{4}: its new pages were put away and its changed pages put back as they were\.$/)).toBeVisible();
  });

  test('once the core says it was undone (undone_at), there is no Undo, on a reload too', async ({ page }) => {
    await toCheck(page);
    await bringIn(page).click();
    await page.getByRole('button', { name: 'Undo this import' }).click();
    await page.getByRole('button', { name: 'Undo import' }).click();
    await expect(page.getByText('Undone: the 120 new pages are removed. Import the same notes again to bring them back. The 15 changed pages have their earlier text again.')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
    await expect(page.getByRole('button', { name: 'Undo this import' })).toHaveCount(0);
  });

  test('an undo that stopped partway offers "Finish the undo", with how far it got; it needs no second question and works after the 24 hours', async ({ page }) => {
    await toCheck(page, 'undo=partial');
    await bringIn(page).click();
    const finish = page.getByRole('region', { name: 'Finish the undo' });
    await expect(finish).toContainText(/^Finish the undo/);
    await expect(finish).toContainText(/An undo of this import started on [A-Z][a-z]{2}\s\d{1,2},\s\d{4} and stopped partway: 40 of 135 pages done\./);
    await expect(finish).toContainText('Finishing it puts away the rest. You can finish it at any time.');
    // a fresh undo is not offered while one is under way (the core's undo_until is null)
    await expect(page.getByRole('button', { name: 'Undo this import' })).toHaveCount(0);
    await finish.getByRole('button', { name: 'Finish the undo' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Undone: the 120 new pages are removed. Import the same notes again to bring them back. The 15 changed pages have their earlier text again.' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Finish the undo' })).toHaveCount(0);
    expect((await importLog()).writes.map((w) => w.do)).toEqual(['commit', 'undo']);
    await page.reload();
    await expect(page.getByText(/^This import was undone on /)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Finish the undo' })).toHaveCount(0);
  });

  test('a busy core on Finish the undo keeps the button, for the same press again', async ({ page }) => {
    await toCheck(page, 'undo=partial,undofinish=busy');
    await bringIn(page).click();
    await page.getByRole('button', { name: 'Finish the undo' }).click();
    await expect(alert(page)).toHaveText('Nyx is busy. Try again in a minute.');
    await expect(page.getByRole('button', { name: 'Finish the undo' })).toBeVisible();
  });

  test('when the core does not say until when (no undo_until), there is no Undo', async ({ page }) => {
    await toCheck(page, 'noundo');
    await bringIn(page).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Notes brought in');
    await expect(page.getByRole('button', { name: 'Undo this import' })).toHaveCount(0);
  });
});

test.describe('a run that is not waiting', () => {
  test('failed: only what the core guarantees, and a way to start again', async ({ page }) => {
    const id = await toCheck(page);
    await setRunState(id, 'failed');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("That import didn't finish");
    await expect(page.getByText("This import didn't finish. No notes were brought in.")).toBeVisible();
    await expect(page.getByRole('link', { name: 'Import again' })).toHaveAttribute('href', '/import');
  });

  test('expired: one line and [Import again]', async ({ page }) => {
    const id = await toCheck(page);
    await setRunState(id, 'expired');
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('This check ran out');
    await expect(page.getByText('This check ran out (after 24 hours).', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Import again' })).toBeVisible();
  });

  test('an import that is not there, or is not yours, is the plain "no page here"', async ({ page }) => {
    await page.goto('/import/1a2b3c4d-5e6f-4a7b-8c9d-0000000000ff');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
    await page.goto('/import/not-an-id');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
  });
});
