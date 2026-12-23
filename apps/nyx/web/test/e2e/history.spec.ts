import { type Page } from '@playwright/test';
import { PAGE, expect, setState, test, writes } from './helpers.ts';
import { plain } from './helpers.ts';
import { H, HISTORY, axe, clockLabel, dayLabel, historyOff, historyOn, watch } from './history-helpers.ts';

// History on (NYX_HISTORY=on, in its own web app behind the same front): the list, the choice of an older version next to the page now, long lists, and what is not there.
const main = (page: Page) => page.getByRole('main');
const row = (page: Page, title: string | RegExp) => main(page).locator('li', { has: page.getByText(title, { exact: typeof title === 'string' }) }).first();
const rows = (page: Page) => main(page).locator('ul.rows-list > li');

test.beforeEach(async () => {
  await historyOn();
  await setState({ shell: 'default' });
});
test.afterEach(() => historyOff());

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

