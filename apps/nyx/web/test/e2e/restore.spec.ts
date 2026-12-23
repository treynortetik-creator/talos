import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PAGE, expect, setNow, setState, test, writes } from './helpers.ts';

const ID = '00000000-0000-4000-8000-000000000001';
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const restores = async () => (await writes()).filter((w) => JSON.stringify(w.body) === JSON.stringify({ restore: ID }));
const bring = (page: Page) => page.getByRole('button', { name: 'Bring it back' });
const pageText = async (page: Page) => ({ h1: await page.locator('h1').innerText(), line: await page.locator('.line').innerText(), body: await page.locator('.body .text').innerText() });

/** Reads the page, deletes it, and ends on Mine with the note. Returns what the page said. */
async function deleteIt(page: Page) {
  await page.goto(PAGE(1));
  const before = await pageText(page);
  await page.getByRole('button', { name: 'Delete this page' }).click();
  await page.getByRole('button', { name: 'Delete this page' }).last().click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  await expect(page.getByRole('status').filter({ hasText: 'Deleted, 30 days then gone.' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  return before;
}
/** What a person would see go wrong with a 4xx/5xx answer to a form post is logged by the browser itself: not an error of the page. */
const watch = (page: Page, errors: string[]) => {
  page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d|5\d\d)|Failed to load resource/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
};

test.beforeEach(() => setState());

test('Bring it back puts the page back as it was, says so once on the page, with its own Origin and no body', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
  const before = await deleteIt(page);
  await expect(main(page)).toContainText('Claude can also bring it back for 30 days.');
  expect(await axe(page)).toEqual([]);
  await bring(page).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByRole('status').filter({ hasText: 'Back in Mine.' })).toBeVisible();
  await expect(page.locator('#saved-h')).toBeFocused();
  expect(await pageText(page)).toEqual(before);
  expect(await restores()).toEqual([{ origin: PUBLIC, body: { restore: ID } }]);
  expect(await axe(page)).toEqual([]);
  await page.reload();
  await expect(page.getByText('Back in Mine.')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a page that cannot come back (404) says so, stays on Mine, and has no button', async ({ page }) => {
  await setState({ restore: 'purged' });
  await deleteIt(page);
  await bring(page).click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  await expect(page.getByRole('status').filter({ hasText: "That page can't come back. It may be gone for good." })).toBeVisible();
  await expect(bring(page)).toHaveCount(0);
  expect((await page.goto(PAGE(1)))!.status()).toBe(404);
});

test('a core that is down says it did not work, offers it again, and the second try works', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
  const before = await deleteIt(page);
  await setNow({ write: 'down' });
  await bring(page).click();
  const note = page.getByRole('status').filter({ hasText: "That didn't work. Try again." });
  await expect(note).toBeVisible();
  await expect(page.locator('#restore-h')).toBeFocused();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  expect(await axe(page)).toEqual([]);
  await setNow({ write: 'ok' });
  await bring(page).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByText('Back in Mine.')).toBeVisible();
  expect(await pageText(page)).toEqual(before);
  expect(errors).toEqual([]);
});

