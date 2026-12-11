import AxeBuilder from '@axe-core/playwright';
import { type Page, request } from '@playwright/test';
import { CORE, PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, expect, noSideways, setState, someoneElseSaves, test, writes } from './helpers.ts';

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

test('a delete that was already done (the core answers the same 200) still ends on Mine with the note', async ({ page }) => {
  await ask(page);
  const api = await request.newContext();
  const r = await api.delete(`http://127.0.0.1:${CORE}/api/pages/00000000-0000-4000-8000-000000000001?base_version=3`, { headers: { origin: PUBLIC, cookie: `nyx_dev=${GOOD_SESSION}` } });
  expect(r.status()).toBe(200);
  await api.dispose();
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  await expect(page.getByText('Deleted, 30 days then gone.')).toBeVisible();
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

test('a delete that fails says Nyx cannot be reached and leaves the page', async ({ page }) => {
  await ask(page);
  await setState({ write: 'down' });
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(main(page)).toContainText("Nyx can't be reached right now. Try again in a minute.");
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover over the break');
});

test('a refusal (403 or 422) says it was not deleted, not that Nyx cannot be reached, and the page stays', async ({ page }) => {
  await ask(page);
  await setState({ write: 'forbidden' });
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  const note = page.getByRole('status').filter({ hasText: "That wasn't deleted" });
  await expect(note).toContainText('Nyx refused it. Nothing changed.');
  await expect(main(page)).not.toContainText("can't be reached");
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover over the break');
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

test('there is no Delete on a page that is not mine', async ({ page }) => {
  await page.goto(PAGE(2));
  await expect(page.getByRole('button', { name: 'Delete this page' })).toHaveCount(0);
});

test('on a phone at 320 the question and the buttons fit', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await ask(page);
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
});

test.describe('without script', () => {
  test.use({ javaScriptEnabled: false });
  test('asks, then deletes, then Mine says so', async ({ page }) => {
    await page.goto(PAGE(1));
    await page.getByRole('button', { name: 'Delete this page' }).click();
    await expect(page.getByRole('heading', { name: 'Delete this page?' })).toBeVisible();
    await page.getByRole('button', { name: 'Delete this page' }).last().click();
    await expect(page).toHaveURL(`${PUBLIC}/`);
    await expect(page.getByText('Deleted, 30 days then gone.')).toBeVisible();
  });
});
