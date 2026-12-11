import AxeBuilder from '@axe-core/playwright';
import { type Page, request } from '@playwright/test';
import { CORE, PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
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

test('after a reload of Mine the note and the button are gone', async ({ page }) => {
  await deleteIt(page);
  await expect(bring(page)).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await expect(page.getByText('Deleted, 30 days then gone.')).toHaveCount(0);
  await expect(bring(page)).toHaveCount(0);
  await expect(page.getByText('Claude can also bring it back for 30 days.')).toHaveCount(0);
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

test('a page that is back already (409 not_deleted) goes to the page with the same note', async ({ page }) => {
  const before = await deleteIt(page);
  const api = await request.newContext();
  const r = await api.post(`http://127.0.0.1:${CORE}/api/pages/${ID}/restore`, { headers: { origin: PUBLIC, cookie: `nyx_dev=${GOOD_SESSION}` } });
  expect(r.status()).toBe(200);
  const again = await api.post(`http://127.0.0.1:${CORE}/api/pages/${ID}/restore`, { headers: { origin: PUBLIC, cookie: `nyx_dev=${GOOD_SESSION}` } });
  expect(again.status()).toBe(409);
  await api.dispose();
  await bring(page).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByRole('status').filter({ hasText: 'Back in Mine.' })).toBeVisible();
  expect(await pageText(page)).toEqual(before);
});

test('a 409 not_deleted for a page that then cannot be read says it cannot come back, and does not go to the page', async ({ page }) => {
  await setState({ restore: 'live_but_gone' });
  await deleteIt(page);
  await bring(page).click();
  await expect(page).toHaveURL(`${PUBLIC}/`);
  await expect(page.getByRole('status').filter({ hasText: "That page can't come back. It may be gone for good." })).toBeVisible();
  await expect(page.getByText('Back in Mine.')).toHaveCount(0);
});

test('signing in again leaves no one-time note behind', async ({ page, context }) => {
  await context.addCookies([{ name: 'nyx-flash', value: `deleted:${ID}`, url: PUBLIC, httpOnly: true }]);
  await page.goto('/sign-in');
  expect((await context.cookies(PUBLIC)).map((c) => c.name)).not.toContain('nyx-flash');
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

test('a network failure says it did not work, and pressing again works', async ({ page }) => {
  await deleteIt(page);
  await page.route(/\/\?\/restore/, (route) => route.abort('failed'));
  await bring(page).click();
  await expect(page.getByRole('status').filter({ hasText: "That didn't work. Try again." })).toBeVisible();
  await expect(page.locator('#restore-h')).toBeFocused();
  expect(await restores()).toEqual([]);
  await page.unroute(/\/\?\/restore/);
  await bring(page).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByText('Back in Mine.')).toBeVisible();
  expect(await restores()).toHaveLength(1);
});

test('a double click makes one POST', async ({ page }) => {
  await deleteIt(page);
  await page.route(/\/\?\/restore/, async (route) => {
    await new Promise((r) => setTimeout(r, 400));
    await route.continue();
  });
  await bring(page).dblclick();
  await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
  await expect(page.getByText('Back in Mine.')).toBeVisible();
  expect(await restores()).toHaveLength(1);
});

test('on a phone at 320 the note fits', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await deleteIt(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});

test.describe('without script', () => {
  test.use({ javaScriptEnabled: false });
  test('Bring it back lands on the page with the note', async ({ page }) => {
    await page.goto(PAGE(1));
    const h1 = await page.locator('h1').innerText();
    await page.getByRole('button', { name: 'Delete this page' }).click();
    await page.getByRole('button', { name: 'Delete this page' }).last().click();
    await expect(page.getByText('Deleted, 30 days then gone.')).toBeVisible();
    await bring(page).click();
    await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
    await expect(page.getByText('Back in Mine.')).toBeVisible();
    await expect(page.locator('h1')).toHaveText(h1);
  });

  test('a failure offers the button again and the second press works', async ({ page }) => {
    await page.goto(PAGE(1));
    await page.getByRole('button', { name: 'Delete this page' }).click();
    await page.getByRole('button', { name: 'Delete this page' }).last().click();
    await expect(page.getByText('Deleted, 30 days then gone.')).toBeVisible();
    await setNow({ write: 'down' });
    await bring(page).click();
    await expect(page.getByText("That didn't work. Try again.")).toBeVisible();
    await setNow({ write: 'ok' });
    await bring(page).click();
    await expect(page).toHaveURL(new RegExp(`${PAGE(1)}$`));
    await expect(page.getByText('Back in Mine.')).toBeVisible();
  });
});
