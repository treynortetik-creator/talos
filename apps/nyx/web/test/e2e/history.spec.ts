import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, expect, setState, test, writes } from './helpers.ts';
import { plain } from './helpers.ts';
import { H, HISTORY, axe, clockLabel, dayLabel, historyOff, historyOn, noSideways, watch } from './history-helpers.ts';

// History on (NYX_HISTORY=on, in its own web app behind the same front): the list, the choice of an older version next to the page now, long lists, and what is not there.
const main = (page: Page) => page.getByRole('main');
const row = (page: Page, title: string | RegExp) => main(page).locator('li', { has: page.getByText(title, { exact: typeof title === 'string' }) }).first();
const rows = (page: Page) => main(page).locator('ul.rows-list > li');

test.beforeEach(async () => {
  await historyOn();
  await setState({ shell: 'default' });
});
test.afterEach(() => historyOff());

test('the page links to History: the plain text became a link, and the link opens the screen', async ({ page }) => {
  await page.goto(PAGE(801));
  const link = page.getByRole('region', { name: 'History' }).getByRole('link', { name: 'See older versions' });
  await expect(link).toHaveAttribute('href', HISTORY(H.mine));
  await link.click();
  await expect(page).toHaveURL(new RegExp(`${HISTORY(H.mine)}$`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('History');
});

test('a page of mine: the intro, a row for each version newest first with what changed and when, the page now marked, and a row for the version brought back', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
  await page.goto(HISTORY(H.mine));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('History');
  await expect(main(page)).toContainText('Every version of this page, newest first. Nothing here is ever deleted unless the page is.');
  await expect(page.locator('a.back')).toHaveAttribute('href', PAGE(801));
  await expect(rows(page)).toHaveCount(6);
  const titles = await rows(page).locator('strong').allInnerTexts();
  expect(titles.map(plain)).toEqual([
    'Added a line about Hana', `You brought back the ${plain(dayLabel(20))} version`, 'Your Claude: Added a quote from chat', 'Changed the title and 2 lines of the body', 'Added a line about holiday dates', 'Wrote the first version',
  ]);
  // the page now is marked, in words, and is no choice; every other row is a link
  await expect(rows(page).first()).toContainText('The page now');
  await expect(rows(page).first().getByRole('link')).toHaveCount(0);
  await expect(rows(page).first()).toContainText(clockLabel(1, '09:20'));
  for (let i = 1; i < 6; i++) await expect(rows(page).nth(i).getByRole('link')).toHaveCount(1);
  await expect(rows(page).first()).toContainText('1 line added');
  // the person is "You", never a name; what their Claude did says so in the headline and not twice
  await expect(main(page)).not.toContainText('Tamsin');
  await expect(rows(page).first().locator('.meta').first()).toContainText('You');
  await expect(rows(page).nth(2)).not.toContainText(/\bYou\b/);
  expect(await axe(page)).toEqual([]);
  expect(errors).toEqual([]);
});

test('choosing an older row is a link: it shows "[date] next to the page now", the legend and the change, crossed out and underlined and said in words', async ({ page }) => {
  await page.goto(HISTORY(H.mine));
  await row(page, `You brought back the ${dayLabel(20)} version`).getByRole('link').click();
  await expect(page).toHaveURL(/\?v=5$/);
  await expect(page.getByRole('heading', { level: 2, name: `${dayLabel(3)} next to the page now` })).toBeVisible();
  await expect(main(page)).toContainText('Crossed out is only in the old version. Underlined is only in the page now.');
  const left = page.getByRole('region', { name: `${dayLabel(3)}, ${clockLabel(3, '10:30')}` });
  const now = page.getByRole('region', { name: 'The page now' });
  await expect(left).toBeVisible();
  await expect(now.locator('ins')).toContainText('Hana is away on January 2.');
  await expect(now.locator('ins .sr-only')).toHaveText('Added: ');
  await expect(left).not.toContainText('Hana is away');
  // the chosen row says so to a screen reader, and by more than colour (a thicker edge)
  const chosen = rows(page).nth(1).getByRole('link');
  await expect(chosen).toHaveAttribute('aria-current', 'true');
  await expect(chosen).toContainText('Selected');
  const widths = await rows(page).locator('a, div.row').evaluateAll((els) => els.map((e) => Number.parseFloat(getComputedStyle(e).borderTopWidth)));
  expect(widths[1]).toBeGreaterThan(widths[2]!);
  expect(await axe(page)).toEqual([]);
  // an older text with something crossed out: the third version said 3:00 PM where the page now says noon
  await row(page, 'Changed the title and 2 lines of the body').getByRole('link').click();
  await expect(page.getByRole('heading', { level: 2, name: `${dayLabel(12)} next to the page now` })).toBeVisible();
  const old = page.getByRole('region', { name: `${dayLabel(12)}, ${clockLabel(12, '16:40')}` });
  await expect(old.locator('del').first()).toContainText('3:00 PM');
  await expect(old.locator('del .sr-only').first()).toHaveText('Removed: ');
  await expect(page.getByRole('region', { name: 'The page now' }).locator('ins').first()).toContainText('noon');
  // a title that differs is a line of its own
  await expect(main(page)).toContainText('Other changes');
  await expect(main(page).locator('del', { hasText: 'Phone cover over the break' })).toBeVisible();
  await expect(main(page).locator('ins', { hasText: 'Holiday phone hours' })).toBeVisible();
});

test('a shared page: the core\'s summary, who suggested and who approved, for you and for others; a check is in the list and is no choice', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(HISTORY(H.team));
  await expect(rows(page)).toHaveCount(6);
  const heads = (await rows(page).locator('strong').allInnerTexts()).map(plain);
  expect(heads).toEqual(['Added a line about opened shelving', 'Shelving changed from 30 to 45 days', 'Added another name for the page', 'Checked, no changes', 'Desks changed from 10 to 14 days', 'Wrote the first version']);
  await expect(rows(page).nth(0)).toContainText('Suggested by Ben, approved by you');
  await expect(rows(page).nth(1)).toContainText('Suggested and approved by you');
  await expect(rows(page).nth(2)).toContainText('Alex Example');
  await expect(rows(page).nth(4)).toContainText('Suggested by Ben, approved by Alex Example');
  // the check: when, who, and no link (it has no version to open, compare or bring back)
  await expect(rows(page).nth(3)).toContainText(clockLabel(30, '09:30'));
  await expect(rows(page).nth(3)).toContainText('Alex Example');
  await expect(rows(page).nth(3).getByRole('link')).toHaveCount(0);
  await expect(rows(page).nth(3)).not.toContainText('The page now');
  await expect(rows(page).first()).toContainText('The page now');
  // the same page, read by someone else: "you" is whoever is asking
  await setState({ shell: 'atlasmember' });
  await page.goto(HISTORY(H.team));
  await expect(rows(page).nth(0)).toContainText('Suggested by you, approved by Ana');
  await expect(rows(page).nth(1)).toContainText('Suggested and approved by Ana');
  expect(await axe(page)).toEqual([]);
});

test('a long list comes in parts: "Next 25 versions" in the way of Search, then "Next 10 versions", with a way back, and a chosen row keeps its part', async ({ page }) => {
  await page.goto(HISTORY(H.long));
  await expect(rows(page)).toHaveCount(25);
  await expect(page.getByRole('link', { name: 'Back to the newest versions' })).toHaveCount(0);
  await expect(rows(page).first()).toContainText('The page now');
  const next = page.getByRole('link', { name: 'Next 25 versions' });
  await next.click();
  await expect(page).toHaveURL(/cursor=/);
  await expect(rows(page)).toHaveCount(25);
  await expect(rows(page).first()).not.toContainText('The page now');
  const second = page.getByRole('link', { name: 'Next 10 versions' });
  await expect(second).toBeVisible();
  await rows(page).nth(3).getByRole('link').click();
  await expect(page).toHaveURL(/cursor=[^&]+&from=25&v=32$/);
  await expect(page.getByRole('heading', { level: 2, name: /next to the page now$/ })).toBeVisible();
  await expect(rows(page)).toHaveCount(25); // (still the same part of the list)
  // on the question too, the next part is what is left (from where this part began)
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(page.getByRole('form', { name: /^Bring back/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Next 10 versions' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Leave it as it is' })).toHaveAttribute('href', /cursor=[^&]+&from=25&v=32$/);
  await page.getByRole('link', { name: 'Next 10 versions' }).click();
  await expect(rows(page)).toHaveCount(10);
  await expect(main(page).getByRole('link', { name: /^Next/ })).toHaveCount(0);
  await expect(rows(page).last()).toContainText('Wrote the first version');
  await page.getByRole('link', { name: 'Back to the newest versions' }).click();
  await expect(page).toHaveURL(new RegExp(`${HISTORY(H.long)}(\\?v=32)?$`));
  await expect(rows(page)).toHaveCount(25);
  expect(await axe(page)).toEqual([]);
});

test('a change over 5,000 lines says so, in the core\'s own words, and nothing is half drawn', async ({ page }) => {
  await page.goto(`${HISTORY(H.large)}?v=1`);
  await expect(main(page)).toContainText('The change is too large to show.');
  await expect(main(page).locator('del, ins')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test('a page that is not there, a brief, and a version that is not there: "not found" in the shell, or no choice made', async ({ page }) => {
  for (const id of ['00000000-0000-4000-8000-000000000009', '00000000-0000-4000-9000-000000000001', '00000000-0000-4000-8000-000000000999']) {
    const res = await page.goto(HISTORY(id));
    expect(res!.status(), id).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("There's no page here");
    await expect(page.locator('nav a[href="/team"]:visible').first()).toBeVisible();
  }
  // a version that is not there (or is the page now, or is not a number) is no choice: the list as it was
  for (const v of ['99', '6', '0', 'x', '-1']) {
    const res = await page.goto(`${HISTORY(H.mine)}?v=${v}`);
    expect(res!.status(), v).toBe(200);
    await expect(rows(page)).toHaveCount(6);
    await expect(page.getByRole('heading', { level: 2 })).toHaveCount(0);
  }
  // a cursor the core does not know is the newest versions, not an error page
  const res = await page.goto(`${HISTORY(H.long)}?cursor=nope`);
  expect(res!.status()).toBe(200);
  await expect(rows(page)).toHaveCount(25);
});

test('a page whose shape is wrong, or that cannot be reached, ends as "failed" and never as a half-drawn list', async ({ page }) => {
  const res = await page.goto(HISTORY('00000000-0000-4000-8000-000000000013'));
  expect([404, 500, 503]).toContain(res!.status());
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('History');
});

test('with scripts off the list and the choice work, as links', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await page.goto(HISTORY(H.mine));
  await expect(rows(page)).toHaveCount(6);
  await rows(page).nth(5).getByRole('link').click();
  await expect(page).toHaveURL(/\?v=1$/);
  await expect(page.getByRole('heading', { level: 2, name: `${dayLabel(24)} next to the page now` })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toBeVisible();
  await context.close();
});

test('someone who can only read a page has nothing to bring back; a member is offered Suggest, a curator and an owner their own way', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${HISTORY(H.team)}?v=2`);
  await expect(page.getByRole('link', { name: 'Suggest bringing this back' })).toHaveAttribute('href', `${PAGE(803)}/suggest?from=2`);
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toHaveCount(0);
  await expect(main(page)).not.toContainText("You're the curator");
  await setState({ shell: 'atlas' });
  await page.goto(`${HISTORY(H.team)}?v=2`);
  await expect(main(page)).toContainText("You're the curator, so you can bring this back yourself. The history will say you did.");
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Suggest bringing this back' })).toHaveCount(0);
  // an owner who is no curator (a Company page of hers) has her own sentence
  await setState({ shell: 'atlasteamonly' });
  await page.goto(`${HISTORY(H.company)}?v=1`);
  await expect(main(page)).toContainText('You own this page, so you can bring this back yourself. The history will say you did.');
  await expect(main(page)).not.toContainText("You're the curator");
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toBeVisible();
  expect(await writes()).toEqual([]);
});

test('no sideways scroll from 320 to 1280 wide, with a version chosen, and the page is the same page', async ({ page }) => {
  for (const [url, shell] of [[`${HISTORY(H.mine)}?v=3`, 'default'], [`${HISTORY(H.team)}?v=2&confirm=1`, 'atlas'], [`${HISTORY(H.mine)}?v=1&confirm=1`, 'default']] as const) {
    await setState({ shell });
    for (const width of [320, 360, 390, 480, 600, 699, 700, 768, 900, 1024, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(url);
      await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
      expect(await noSideways(page), `${url} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
});

test('signed out: a request goes to sign-in (and History is a place to come back to while it is on)', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: PUBLIC });
  const page = await context.newPage();
  await page.goto(HISTORY(H.mine));
  await expect(page).toHaveURL(new RegExp(`/sign-in\\?return_to=${encodeURIComponent(HISTORY(H.mine))}$`));
  await expect(page.locator('input[name=return_to]').first()).toHaveValue(HISTORY(H.mine));
  await context.close();
});

test('old rows: no person is "Someone" and no channel is no channel; a check with neither says so too; the source with no day is no error', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
  await page.goto(HISTORY(H.old));
  await expect(rows(page)).toHaveCount(4);
  const titles = await rows(page).locator('strong').allInnerTexts();
  expect(titles).toEqual(['Changed the title and 2 lines of the body', 'Checked, no changes', 'Changed the title and 2 lines of the body', 'Wrote the first version']);
  await expect(rows(page).first()).toContainText('The page now');
  await expect(rows(page).nth(0).locator('.meta').first()).toContainText('You');
  for (const i of [1, 2, 3]) await expect(rows(page).nth(i).locator('.meta').first()).toContainText('. Someone');
  await expect(main(page)).not.toContainText('Your Claude');
  await expect(main(page)).not.toContainText('Tamsin');
  expect(await axe(page)).toEqual([]);
  // the oldest, against the page now, with its source that has a text and no day
  await rows(page).nth(3).getByRole('link').click();
  await expect(page.getByRole('heading', { level: 2, name: /next to the page now$/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('a page that began as a suggestion: version 1 says who suggested and who approved, like a merge', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(HISTORY(H.suggested));
  await expect(rows(page)).toHaveCount(2);
  const last = rows(page).last();
  await expect(last.locator('strong')).toHaveText('Wrote the first version');
  await expect(last.locator('.meta').first()).toContainText('Suggested by Ben, approved by you');
  await expect(rows(page).first().locator('.meta').first()).toContainText('You');
  // its source has no day and the page now has one: a line of words in the change, never an error
  await last.getByRole('link').click();
  await expect(page.getByRole('heading', { level: 2, name: /next to the page now$/ })).toBeVisible();
  await expect(main(page)).toContainText('Safety meeting');
  await setState({ shell: 'atlasmember' });
  await page.goto(HISTORY(H.suggested));
  await expect(rows(page).last().locator('.meta').first()).toContainText('Suggested by you, approved by Ana');
});

test('a page that was deleted and brought back from Deleted: the core\'s own summaries', async ({ page }) => {
  await page.goto(HISTORY(H.restored));
  const titles = await rows(page).locator('strong').allInnerTexts();
  expect(titles).toEqual(['Brought the page back from Deleted', 'Deleted the page', 'Changed the title and 2 lines of the body', 'Wrote the first version']);
});
