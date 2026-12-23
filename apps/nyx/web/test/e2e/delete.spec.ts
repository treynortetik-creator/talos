import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PAGE, expect, setState, someoneElseSaves, test, writes } from './helpers.ts';

test.beforeEach(() => setState());
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const ask = async (page: Page, n = 1): Promise<void> => {
  await page.goto(PAGE(n));
  await page.getByRole('button', { name: 'Delete this page' }).click();
  await expect(page.getByRole('heading', { name: 'Delete this page?' })).toBeVisible();
};

test('Delete asks first, in the words; "Keep it" leaves the page as it was and deletes nothing', async ({ page }) => {
  await ask(page);
  await expect(page.getByRole('heading', { name: 'Delete this page?' })).toBeFocused();
  await expect(main(page)).toContainText("It's gone from Mine now and deleted for good after 30 days.");
  expect(await axe(page)).toEqual([]);
  await page.getByRole('link', { name: 'Keep it' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover over the break');
  await expect(page.getByRole('heading', { name: 'Delete this page?' })).toHaveCount(0);
  expect(await writes()).toEqual([]);
});

test('confirming deletes it with the version it was looking at and its own Origin, and Mine says so once', async ({ page }) => {
  await ask(page);
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await expect(page.getByRole('status').filter({ hasText: 'Deleted, 30 days then gone.' })).toBeVisible();
  const w = await writes();
  expect(w).toEqual([{ origin: PUBLIC, body: { delete: '00000000-0000-4000-8000-000000000001', base_version: '3' } }]);
  expect(await axe(page)).toEqual([]);
  await page.reload();
  await expect(page.getByText('Deleted, 30 days then gone.')).toHaveCount(0);
  expect((await page.goto(PAGE(1)))!.status()).toBe(404);
});

test('a 409 shows the conflict\'s words on the page as it now is, deletes nothing, and a second try works', async ({ page }) => {
  await ask(page);
  await someoneElseSaves(1);
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  const note = page.getByRole('status').filter({ hasText: 'This page changed' });
  await expect(note).toContainText("Bram Ostrow saved a new version at Nov 20, 9:30 AM, so it wasn't deleted. Here is the page now. Delete it again if you still want to.");
  await expect(main(page)).not.toContainText('Pick what to keep');
  await expect(page.getByRole('button', { name: 'Delete this page' })).toBeVisible();
  await expect(page.locator('#delete-note-h')).toBeFocused();
  await expect(main(page)).toContainText('Bram added this line.');
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await page.getByRole('button', { name: 'Delete this page' }).click();
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  expect((await writes()).at(-1)!.body).toMatchObject({ base_version: '4' });
});

test('a delete with no version in the form is refused (never read as version 0)', async ({ page }) => {
  await page.goto(PAGE(1));
  await page.getByRole('button', { name: 'Delete this page' }).click();
  await page.evaluate(() => document.querySelector('input[name="base_version"]')?.remove());
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(main(page)).not.toContainText('Deleted, 30 days then gone.');
  expect((await page.goto(PAGE(1)))!.status()).toBe(200);
});

test('deleting the page clears its draft from this device', async ({ page }) => {
  await page.goto(`${PAGE(1)}/edit`);
  await expect(page.locator('form#edit[data-ready]')).toHaveCount(1);
  await page.getByLabel('Title', { exact: true }).fill('A draft that must not outlive the page');
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')).length)).toBe(1);
  await page.goto(PAGE(1));
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: 'Delete this page' }).click();
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')))).toEqual([]);
});

