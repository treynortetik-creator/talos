import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PAGE, expect, setState, test, writes } from './helpers.ts';
import { H, HISTORY, axe, historyOff } from './history-helpers.ts';

// History is off unless NYX_HISTORY is "on": these run against the plain web app. The page keeps today's small History panel, and there is no such screen.
const main = (page: Page) => page.getByRole('main');

// (the plain web app, whatever test came before: the front is set back, not trusted to have been)
test.beforeEach(async () => {
  await historyOff();
  await setState({ shell: 'default' });
});

test('flag off: the page keeps its History panel as plain text, with no link and no button', async ({ page }) => {
  await page.goto(PAGE(1));
  const panel = page.getByRole('region', { name: 'History' });
  await expect(panel).toContainText('Version 3, saved by you');
  await expect(panel.getByText('See older versions')).toBeVisible();
  await expect(panel.getByRole('link')).toHaveCount(0);
  await expect(panel.getByRole('button')).toHaveCount(0);
  await expect(page.locator('a[href$="/history"]')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('flag off: /page/:id/history answers "not found" inside the shell, for a page of mine, a shared page, a page that is not there and a brief', async ({ page }) => {
  for (const id of [H.mine, H.team, '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000009', '00000000-0000-4000-9000-000000000001']) {
    const res = await page.goto(HISTORY(id));
    expect(res!.status(), id).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
    await expect(page.locator('nav a[href="/team"]:visible').first()).toBeVisible();
  }
  expect(await axe(page)).toEqual([]);
});

test('flag off: a version is no prefill for Suggest (from= is ignored) and nothing is asked of the core for it', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${PAGE(803)}/suggest?from=2`);
  await expect(page.getByRole('textbox', { name: 'With your change', exact: true })).toBeVisible();
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue('');
  await expect(page.locator('input[name=brought_back_from]')).toHaveCount(0);
  expect(await writes()).toEqual([]);
});

test('flag off: the sign-in page keeps no return_to for the History screen, and still keeps the other words of a page', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: PUBLIC });
  const page = await context.newPage();
  const to = (path: string) => `/sign-in?return_to=${encodeURIComponent(path)}`;
  await page.goto(to(`${HISTORY(H.mine)}`));
  await expect(page.locator('input[name=return_to]')).toHaveCount(0);
  await page.goto(to(`${PAGE(1)}/edit`));
  await expect(page.locator('input[name=return_to]').first()).toHaveValue(`${PAGE(1)}/edit`);
  await context.close();
});

test('flag off: Mine and a page still open, and a page of mine keeps its edit link', async ({ page }) => {
  await page.goto(PAGE(1));
  await expect(main(page).getByRole('link', { name: 'Edit this page' })).toBeVisible();
});

test('flag off: a version left in a form is no part of a proposal (the core is never told of a bring back)', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${PAGE(803)}/suggest`);
  const token = await page.locator('input[name=token]').inputValue();
  const body = (await page.locator('textarea[name=body]').inputValue()) + '\nA new line.';
  const r = await page.request.post(`${PAGE(803)}/suggest?/send`, {
    form: { body, reason: 'Why', source_text: 'Notes', source_date: '2026-12-07', base_version: '5', brought_back_from: '2', token }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0,
  });
  expect(r.status()).toBe(303);
  const sent = (await writes()).filter((w) => 'page_id' in (w.body as object));
  expect(sent).toHaveLength(1);
  expect(sent[0]!.body).not.toHaveProperty('brought_back_from');
});
