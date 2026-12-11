// The Import screen, step 1: the imports done in the last 24 hours, each with what came in and, while the core says it can be, Undo (the same question and answer as after an import).
import { type Page } from '@playwright/test';
import { expect, importLog, noSideways, setState, test } from './helpers.ts';
import { axe, openChoose } from './import-helpers.ts';

test.beforeEach(() => setState());

const section = (page: Page) => page.getByRole('region', { name: 'Recent imports' });

test.describe('Recent imports', () => {
  test('none done: the section is left out', async ({ page }) => {
    await openChoose(page);
    await expect(page.getByRole('heading', { name: 'Recent imports' })).toHaveCount(0);
  });

  test('the ones that can be undone or finished; not the past-24-hours or the undone; each with its counts', async ({ page }) => {
    await openChoose(page, 'recent=two');
    const rows = section(page).getByRole('listitem');
    await expect(rows).toHaveCount(2); // the core lists four done: two have no undo_until and no unfinished undo
    await expect(rows.first()).toContainText(/^Import to Mine, /);
    await expect(rows.first()).toContainText('Brought in 3 notes: 3 new.');
    await expect(rows.first().getByRole('link', { name: /^Undo the import to Mine from / })).toBeVisible();
    await expect(rows.last()).toContainText('Brought in 3 notes: 3 new.');
    await expect(rows.last().getByRole('link', { name: /^Finish the undo of the import to Mine from / })).toHaveText('Finish the undo');
    await expect(rows.last().getByRole('link', { name: /^Undo the import/ })).toHaveCount(0);
  });

  test('Finish the undo: the existing finish path of the done screen', async ({ page }) => {
    await openChoose(page, 'recent=two');
    await section(page).getByRole('link', { name: /^Finish the undo/ }).click();
    await expect(page.getByRole('region', { name: 'Finish the undo' })).toContainText('stopped partway: 1 of 3 pages done.');
  });

  test('Undo: the same question, then the result; the row stays without Undo', async ({ page }) => {
    await openChoose(page, 'recent=two');
    await section(page).getByRole('link', { name: /^Undo the import/ }).click();
    await expect(page.getByText('Undo puts away the 3 new pages. Pages edited since stay. Importing the same folder again brings the put-away pages back.')).toBeVisible();
    await page.getByRole('button', { name: 'Undo import' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Undone: the 3 new pages are removed. Import the same notes again to bring them back.' })).toBeVisible();
    expect((await importLog()).writes.map((w) => w.do)).toEqual(['undo']);
    await page.goto('/import');
    // an undone import has no undo_until: the core keeps it out of the list, and the list shows what is left
    await expect(section(page).getByRole('listitem')).toHaveCount(1);
    await expect(section(page).getByRole('link', { name: /^Finish the undo/ })).toBeVisible();
  });

  test('the list is not drawn when the core cannot be read; the rest of the screen works', async ({ page }) => {
    await openChoose(page, 'recent=two,list=fail');
    await expect(page.getByRole('heading', { name: 'Recent imports' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send for checking' })).toBeVisible();
  });

  test('axe clean and no sideways scroll at 320', async ({ page }) => {
    await openChoose(page, 'recent=two');
    await page.setViewportSize({ width: 320, height: 800 });
    expect(await noSideways(page)).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
  });
});
