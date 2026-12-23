import { type Page, request } from '@playwright/test';
import { CORE, PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, PR, expect, pageNow, plain, setNow, setState, someoneElseSaves, test, writes } from './helpers.ts';
import { H, HISTORY, axe, dayLabel, dayYear, historyOff, historyOn, watch } from './history-helpers.ts';

// Bring this version back: the question, the send against the version shown, the answer. Mine through the core's own route; a curator through a proposal approved now;
// everyone else through Suggest. History is on (its own web app behind the same front).
const main = (page: Page) => page.getByRole('main');
const rows = (page: Page) => main(page).locator('ul.rows-list > li');
const bringings = async () => (await writes()).filter((w) => 'bring_back' in (w.body as object));
const proposals = async () => (await writes()).filter((w) => 'page_id' in (w.body as object));
const V2 = `${HISTORY(H.mine)}?v=2`;
const ask = async (page: Page, url = V2) => {
  await page.goto(url);
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(page.getByRole('form', { name: /^Bring back the .* version\?$/ })).toBeVisible();
};
const yes = (page: Page) => page.getByRole('button', { name: 'Yes, bring it back' });

test.beforeEach(async () => {
  await historyOn();
  await setState({ shell: 'default' });
});
test.afterEach(() => historyOff());

test('Mine: the question, then the version is the page: one POST, with its own Origin and the version shown, then the done note and a new row', async ({ page }) => {
  const errors: string[] = [];
  watch(page, errors);
  await page.goto(V2);
  expect(await axe(page)).toEqual([]);
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await expect(page).toHaveURL(/\?v=2&confirm=1$/);
  const q = page.getByRole('form', { name: `Bring back the ${dayLabel(20)} version?` });
  await expect(q).toContainText("It becomes the page. Today's version stays in this list.");
  await expect(q.locator('strong')).toBeFocused();
  await expect(q.getByRole('link', { name: 'Leave it as it is' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  expect(await writes()).toEqual([]);
  const before = (await pageNow(801)).body as string;
  await yes(page).click();
  const done = page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` });
  await expect(done).toBeVisible();
  await expect(done).toContainText("It's the page now. The one it replaced is still in this list, so you can undo this the same way.");
  await expect(done.locator('strong')).toBeFocused();
  await expect(done.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', PAGE(801));
  // one POST, to the core's route, from this app's own address, naming the version that was shown (6)
  expect(await bringings()).toEqual([{ origin: PUBLIC, body: { bring_back: H.mine, n: '2', base_version: 6 } }]);
  expect((await pageNow(801)).version).toBe(7);
  expect((await pageNow(801)).body).not.toBe(before);
  expect((await pageNow(801)).body).toContain('Nobody covers December 25');
  // the list has the new row on top, the page now; the version it replaced is still there
  await expect(rows(page)).toHaveCount(7);
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(20)} version`);
  await expect(rows(page).first()).toContainText('The page now');
  await expect(rows(page).nth(1)).toContainText('Added a line about Hana');
  expect(await axe(page)).toEqual([]);
  // said once: a reload does not say it again
  await page.reload();
  await expect(page.getByText(`The version from ${dayLabel(20)} is back`)).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the page changed while the person looked: "Someone else changed this page", nothing sent, the comparison made again, and the person decides again', async ({ page }) => {
  await ask(page);
  await someoneElseSaves(801, true);
  await yes(page).click();
  const note = page.getByRole('region', { name: 'Someone else changed this page' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('Bram Ostrow saved a new version at');
  await expect(note).toContainText('Nothing was brought back.');
  await expect(note.locator('strong')).toBeFocused();
  // (the page is read first, and a page that is not the version shown is not sent to: the core was never asked)
  expect(await bringings()).toHaveLength(0);
  expect((await pageNow(801)).version).toBe(7);
  expect((await pageNow(801)).body).toContain('Bram added this line.');
  // the list and the comparison are the page as it is now, and the question is not asked again for the person
  await expect(rows(page).first()).toContainText('The page now');
  await expect(rows(page)).toHaveCount(7);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'The page now' }).locator('ins', { hasText: 'Bram added this line.' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  // asking again, from the new version, is the person's own choice
  await page.getByRole('link', { name: 'Bring this version back' }).click();
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(20)} is back` })).toBeVisible();
  expect((await bringings()).map((w) => (w.body as { base_version: number }).base_version)).toEqual([7]);
});

test('the core says no, or may have got it: "That wasn\'t brought back", or "That may have been brought back" with nothing offered again; nothing is ever said to be brought back', async ({ page }) => {
  await setNow({ write: 'forbidden' });
  await ask(page);
  await yes(page).click();
  await expect(page.getByRole('region', { name: "That wasn't brought back" })).toContainText('Nyx refused it. Nothing changed.');
  await expect(page.getByText(/is back$/)).toHaveCount(0);
  for (const write of ['down', 'error']) {
    await setState({ shell: 'default', write });
    await ask(page);
    await yes(page).click();
    const note = page.getByRole('region', { name: 'That may have been brought back' });
    await expect(note).toBeVisible();
    await expect(note).toContainText('Check the list below before you try again.');
    await expect(note.locator('strong')).toBeFocused();
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  }
  expect((await pageNow(801)).version).toBe(6);
});

test('a shared page, a curator: the same bring-back route as Mine (self-approved, no source needed), every field of the version put back, then Done', async ({ page }) => {
  await setState({ shell: 'atlas' });
  const before = await pageNow(803);
  await ask(page, `${HISTORY(H.team)}?v=2`);
  await expect(page.getByRole('form', { name: `Bring back the ${dayLabel(40)} version?` })).toBeVisible();
  await yes(page).click();
  await expect(page.getByRole('status', { name: `The version from ${dayLabel(40)} is back` })).toBeVisible();
  // one POST to the route of the page's own versions, naming the version shown: no proposal is made
  expect(await bringings()).toEqual([{ origin: PUBLIC, body: { bring_back: H.team, n: '2', base_version: 5 } }]);
  expect(await proposals()).toEqual([]);
  // every field is the old version's: title, one line, words, other names, source with its link, section, review date
  const now = await pageNow(803);
  expect(now.version).toBe(6);
  expect({ title: now.title, one_line: now.one_line, body: now.body, aliases: now.aliases, source: now.source, section: now.section, review: now.review.by }).toEqual({
    title: 'Shelving returns window', one_line: 'How long customers have to send shelving and desks back.',
    body: 'Customers can send back unopened shelving within 30 days of delivery and desks within 14 days.\n', aliases: ['returns window'],
    source: { text: 'Returns meeting', link: 'https://files.example.test/f/returns', date: '2026-10-30' }, section: 'Returns', review: '2027-02-01',
  });
  for (const k of ['title', 'one_line', 'aliases', 'section'] as const) expect(now[k], k).not.toEqual(before[k]);
  expect(now.source).not.toEqual(before.source);
  // the history says who did it, and what it brought back, as for a page of mine
  await expect(rows(page).first()).toContainText(`You brought back the ${dayLabel(40)} version`);
  await expect(rows(page).first()).toContainText('Suggested and approved by you');
  await expect(rows(page).first()).toContainText('The page now');
  expect(await axe(page)).toEqual([]);
});

test('a member cannot bring a version back: no question for their address, and the core\'s answer is 403 not_yours', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(`${HISTORY(H.team)}?v=2&confirm=1`);
  await expect(page.getByRole('form', { name: /^Bring back/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Bring this version back' })).toHaveCount(0);
  const api = await request.newContext();
  const r = await api.post(`http://127.0.0.1:${CORE}/api/pages/${H.team}/versions/2/bring-back`, { data: { base_version: 5 }, headers: { origin: PUBLIC, cookie: `nyx_dev=${GOOD_SESSION}` } });
  expect(r.status()).toBe(403);
  expect((await r.json()).error.code).toBe('not_yours');
  await api.dispose();
  expect((await pageNow(803)).version).toBe(5);
});

const fillWhere = async (page: Page) => {
  await page.getByLabel('Where does this come from?', { exact: true }).fill('Returns meeting');
  await page.getByLabel('Source date', { exact: true }).fill('2026-12-07');
};

test('Suggest bringing this back does not write over an unsent draft of the person\'s own change, and its own words are kept with the version for Finish later', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  const reason = page.getByLabel('Why change it?', { exact: true });
  await page.goto(`${PAGE(803)}/suggest`);
  await reason.fill('My own reason, not sent');
  await page.waitForTimeout(100);
  // the bring back opens with its own words; the draft above is still there
  await page.goto(`${PAGE(803)}/suggest?from=2`);
  await expect(reason).toHaveValue(`Bring back the ${plain(dayYear(40))} version`);
  await reason.fill('Because the old window was right');
  await fillWhere(page);
  await page.waitForTimeout(100);
  await page.getByRole('link', { name: 'Finish later' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(803)}$`));
  // the person's own change is as they left it
  await page.goto(`${PAGE(803)}/suggest`);
  await expect(reason).toHaveValue('My own reason, not sent');
  await expect(page.locator('input[name=brought_back_from]')).toHaveCount(0);
  // another version has a draft of its own: it starts as a new bring back, and the first one is not written over
  await page.goto(`${PAGE(803)}/suggest?from=3`);
  await expect(reason).toHaveValue(`Bring back the ${plain(dayYear(20))} version`);
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('3');
  await reason.fill('Because of version three');
  await page.waitForTimeout(100);
  // the bring back is as they left it, and still says which version it is
  await page.goto(`${PAGE(803)}/suggest?from=2`);
  await expect(reason).toHaveValue('Because the old window was right');
  await expect(page.locator('input[name=brought_back_from]')).toHaveValue('2');
  await page.getByRole('button', { name: 'Send the suggestion' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect((await proposals())[0]!.body).toMatchObject({ brought_back_from: 2, reason: 'Because the old window was right' });
  // sent: the bring back's words are gone, the person's own are not
  await page.goto(`${PAGE(803)}/suggest`);
  await expect(reason).toHaveValue('My own reason, not sent');
});

