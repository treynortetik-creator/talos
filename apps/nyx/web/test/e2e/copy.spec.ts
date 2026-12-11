// The one copy component (CopyBlock), through the brief button, where its text is not shown.
import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { copiedTexts, copyAsked, expect, fakeClipboard, selectedText, setState, test, type ClipboardMode } from './helpers.ts';

const REQUEST = "Make today's Nyx brief now: read my mail, calendar, chat messages and meetings since the last brief, save what's worth keeping to Mine, and write today's brief.";
const NOTE = 'Copies the request. Paste it to Claude Code.';

test.beforeEach(() => setState());

const open = async (page: Page, mine: string, clipboard: ClipboardMode = 'ok') => {
  await setState({ mine });
  await fakeClipboard(page, clipboard);
  await page.clock.install();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
  await page.waitForLoadState('networkidle'); // a tap before this would be a plain page load
};
const button = (page: Page) => page.getByRole('button', { name: /^(Make today's brief now|Copied)$/ });
const status = (page: Page) => page.getByRole('status');

for (const [mine, note] of [
  ['arrived', `${NOTE} This version stays in your history.`],
  ['notarrived', 'The button copies the request. Paste it to Claude Code. If this happens two days running, check your morning run in Settings.'],
] as const)
  test(`${mine}: the brief button copies the request exactly, says "Copied" for 3 seconds in the button and in the one live region, with the helper under it`, async ({ page }) => {
    await open(page, mine);
    await expect(page.getByRole('region', { name: /brief/i })).toContainText(note);
    // the request itself is not shown; only the button
    await expect(page.getByText(REQUEST)).toHaveCount(0);
    await expect(button(page)).toHaveText("Make today's brief now");
    await button(page).click();
    expect(await copiedTexts(page)).toEqual([REQUEST]); // the exact text: no new line at the end, no other words
    expect(await copyAsked(page), 'asked for inside the tap').not.toContain(false);
    await expect(button(page)).toHaveText('Copied');
    await expect(status(page)).toHaveText('Copied');
    await expect(status(page)).toHaveCount(1);
    await page.clock.fastForward(2900);
    await expect(button(page)).toHaveText('Copied');
    await expect(status(page)).toHaveText('Copied');
    await page.clock.fastForward(200);
    await expect(button(page)).toHaveText("Make today's brief now");
    await expect(status(page)).toHaveText('');
    await expect(page.getByRole('region', { name: /brief/i })).toContainText(note); // the helper stays
    expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
  });

test('a second tap inside the 3 seconds starts them again', async ({ page }) => {
  await open(page, 'arrived');
  await button(page).click();
  await page.clock.fastForward(2000);
  await button(page).click();
  expect(await copiedTexts(page)).toEqual([REQUEST, REQUEST]);
  await page.clock.fastForward(2000);
  await expect(button(page)).toHaveText('Copied');
  await page.clock.fastForward(1100);
  await expect(button(page)).toHaveText("Make today's brief now");
});

for (const mode of ['reject', 'throw', 'none'] as const)
  test(`when copying fails (${mode}) it never says "Copied": the text is shown, selected, so it can be copied by hand`, async ({ page }) => {
    await open(page, 'arrived', mode);
    await expect(page.getByText(REQUEST)).toHaveCount(0);
    await button(page).click();
    await expect(page.getByText(REQUEST, { exact: true })).toBeVisible();
    expect(await selectedText(page)).toBe(REQUEST);
    await expect(status(page)).not.toHaveText('Copied');
    await expect(page.getByText('Copied', { exact: true })).toHaveCount(0);
    await expect(button(page)).toHaveText("Make today's brief now");
    await page.clock.fastForward(4000);
    await expect(page.getByText('Copied', { exact: true })).toHaveCount(0);
    expect(await copiedTexts(page)).toEqual([]);
  });

test('the shown text wraps: no sideways scroll at 320', async ({ page }) => {
  await open(page, 'arrived', 'none');
  await page.setViewportSize({ width: 320, height: 800 });
  await button(page).click();
  await expect(page.getByText(REQUEST, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
});
