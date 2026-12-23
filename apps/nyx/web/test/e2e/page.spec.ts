import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, expect, setState, test } from './helpers.ts';

test.beforeEach(() => setState());
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);

test('my own page: place, title, one line, my actions, facts, linked from, history', async ({ page }) => {
  await page.goto(PAGE(1));
  await expect(page.getByRole('link', { name: 'Mine', exact: true }).first()).toBeVisible();
  await expect(main(page)).toContainText('Mine, only you can see this');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Phone cover over the break');
  await expect(main(page)).toContainText("Who answers the phones from December 21 to January 2, and what's still open.");
  // Edit is a real link to the editor; the others have no screen yet and are plain text, not links and not buttons (ruled)
  await expect(page.getByRole('link', { name: 'Edit this page' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}1\/edit$/);
  for (const t of ['Suggest it for My team', 'See older versions']) {
    await expect(page.getByText(t, { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: t })).toHaveCount(0);
    await expect(page.getByRole('link', { name: t })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'Delete this page' })).toBeVisible();
  await expect(main(page)).not.toContainText("It moves to Deleted for 30 days, then it's gone."); // (a line the ruling gave for a screen that is not this one)
  await expect(page.getByText('Suggest a change')).toHaveCount(0);
  const facts = page.locator('dl.facts');
  await expect(facts).toContainText('OwnerYou');
  await expect(facts.getByRole('link', { name: 'Chat with Lucinda Varga' })).toHaveAttribute('href', 'https://chat.example.test/c/9');
  await expect(facts).toContainText('Dec 7, 2026');
  await expect(facts).toContainText('CheckedDec 8, 2026');
  await expect(facts).toContainText('Review byJan 4, 2027 In date');
  const linked = page.getByRole('region', { name: 'Linked from' });
  await expect(linked.getByRole('link', { name: 'Weekend door cover' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}2$/);
  await expect(linked).toContainText('My team');
  await expect(linked).toContainText('Company');
  const history = page.getByRole('region', { name: 'History' });
  await expect(history).toContainText('Version 3, saved by you');
  await expect(history).toContainText('Dec 8, 2026, 6:41 AM');
  await expect(main(page).getByRole('heading', { name: 'What was said' })).toBeVisible();
  await expect(main(page).locator('blockquote')).toContainText('We can do nine to three');
  expect(await axe(page)).toEqual([]);
});

test('page links: one the server resolved is a link to its page, one it did not is the same words and no link; the browser asks nobody', async ({ page }) => {
  const calls: string[] = [];
  page.on('request', (r) => calls.push(r.url()));
  await page.goto(PAGE(1));
  await page.waitForLoadState('networkidle');
  const first = page.locator('.rich > p').first();
  await expect(first).toContainText('See Weekend door cover and the office calendar.');
  await expect(first).not.toContainText('[[');
  await expect(first.getByRole('link')).toHaveCount(1);
  await expect(first.getByRole('link', { name: 'Weekend door cover' })).toHaveAttribute('href', /\/page\/0{8}-0000-4000-8000-0{11}2$/);
  await expect(first.getByText('the office calendar')).toBeVisible();
  expect(calls.filter((u) => /\/api\/|:44940/.test(u))).toEqual([]);
  expect(await axe(page)).toEqual([]);
  await first.getByRole('link', { name: 'Weekend door cover' }).click();
  await expect(page).toHaveURL(/\/page\/0{8}-0000-4000-8000-0{11}2$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Returns: the window for sending back');
});

test('page text is untrusted: nothing in it becomes markup, script or a bad link', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await page.goto(PAGE(5));
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(dialogs).toEqual([]);
  const text = page.locator('.rich');
  await expect(text).toContainText('<script>window.__pwned=1</script>');
  await expect(text).toContainText('<img src=x onerror="window.__pwned=1">');
  await expect(text.locator('script, img, iframe, object, embed')).toHaveCount(0);
  await expect(text.locator('strong')).toHaveText('bold');
  const hrefs = await text.locator('a').evaluateAll((as) => as.map((a) => a.getAttribute('href')));
  expect(hrefs).toEqual(['https://example.test/ok']);
  await expect(text).toContainText('click me');
  await expect(text.locator('[onerror], [onclick]')).toHaveCount(0);
});

test('a page that is not there, and one you may not see, answer the same 404 in the same words', async ({ page }) => {
  const seen: [number, string][] = [];
  for (const path of [PAGE(9), PAGE(10), '/page/not-an-id', '/page/00000000-0000-4000-8000-000000000999']) {
    const res = (await page.goto(path))!;
    seen.push([res.status(), (await main(page).innerText()).trim()]);
  }
  expect(seen.map((s) => s[0])).toEqual([404, 404, 404, 404]);
  expect(new Set(seen.map((s) => s[1]))).toEqual(new Set(["There's no page here"]));
});

