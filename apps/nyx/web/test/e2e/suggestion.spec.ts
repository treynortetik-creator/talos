import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, PR, expect, noSideways, setState, someoneElse, test, violations, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const SUG = (n: number) => `/suggestion/${PR(n)}`;
const drafts = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));
const lastWrite = async () => (await writes()).at(-1)!;
// (the mock's world, test/mock/reviews.ts: Ben's suggestions 1 to 3, 5 to 10, 13 to 15 and 17; Ana's own 4, 11, 12 and 16)

test('sent: where it is, what was sent (crossed out and underlined, and said), why and from where; Back to Mine and Take it back, and no approval for a member', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(8));
  await expect(page).toHaveTitle('Sent to Alex Example · Nyx');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sent to Alex Example');
  await expect(main(page)).toContainText(/(Today|Yesterday) at \d+:\d\d\s(AM|PM)\. The page still says "A line about return labels\." until they or a curator approves it\./);
  const where = page.getByRole('region', { name: 'Where it is' });
  await expect(where.getByRole('listitem')).toHaveCount(3);
  await expect(where).toContainText('Waiting on Alex Example');
  await expect(where).toContainText('The owner or a curator can approve it, ask you a question, or reject it with a reason.');
  await expect(where).toContainText('Their answer');
  await expect(where).toContainText('Shows on your Mine page, under Your suggestions.');
  const sent = page.getByRole('region', { name: 'What you sent' });
  await expect(sent.locator('del')).toHaveText(/labels\./);
  await expect(sent.locator('ins')).toContainText('the new limit of 45 days');
  await expect(sent.locator('del .sr-only')).toHaveText('Removed: ');
  await expect(sent.locator('ins .sr-only').first()).toHaveText('Added: ');
  await expect(sent).toContainText('Why: Finance changed the limit on the 18th.');
  await expect(sent).toContainText('From: Depot meeting notes, Dec 4, 2026');
  await expect(page.getByRole('link', { name: 'Back to Mine' })).toHaveAttribute('href', '/');
  await expect(page.getByRole('button', { name: 'Take it back' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve it myself' })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('a curator may approve her own suggestion from here: it names the revision, and the done screen says what the history says', async ({ page }) => {
  await setState({ shell: 'atlas' });
  await page.goto(SUG(4));
  await expect(page.getByRole('region', { name: 'Where it is' })).toContainText("You're a curator, so you can approve it yourself any time.");
  await page.getByRole('button', { name: 'Approve it myself' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("You approved your own change; it's in the history");
  const w = await lastWrite();
  expect(w.origin).toBe(PUBLIC);
  expect(w.body).toEqual({ decision: 'approve', revision: 1 });
  await expect(main(page)).toContainText(/(Today|Yesterday) at \d+:\d\d\s(AM|PM)\. The page now says "A line about weekend cover, and the new limit of 45 days\.", and everyone in Atlas sees it\. Ben has been told\./);
  const hist = page.getByRole('region', { name: 'What the history says' });
  await expect(hist).toContainText(/Changed "A line about weekend cover\." to "A line about weekend cover, and the new limit of 45 days\."\. Suggested and approved by you, [A-Z][a-z]{2}\s\d+, \d+:\d\d\s(AM|PM)\./);
  await expect(page.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', PAGE(44));
  await expect(page.getByRole('link', { name: 'See the history' })).toHaveAttribute('href', `${PAGE(44)}#his-h`);
  expect(await axe(page)).toEqual([]);
  // the page is the new one, and the history on it says both names
  await page.getByRole('link', { name: 'Open the page' }).click();
  await expect(main(page)).toContainText('new limit of 45 days');
  await expect(main(page)).toContainText('suggested and approved by you');
});

test('Take it back withdraws it, and the page says so; with an own answer already in, the screen is the same', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(8));
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You took this back');
  expect((await lastWrite()).body).toEqual({});
  await expect(page.getByRole('button', { name: 'Take it back' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send it again' })).toBeVisible();
  expect(await axe(page)).toEqual([]);
});

test('a question: the words of the question, an answer box and the words, and an answer is sent without the words when they did not change', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(5));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ana has a question');
  await expect(main(page)).toContainText('Is the greeting for the main line only?');
  await expect(main(page)).toContainText('Answer it, or change the words. The page stays as it is until then.');
  await page.getByRole('button', { name: 'Send my answer' }).click();
  await expect(main(page)).toContainText('Add your answer.');
  expect(await writes()).toEqual([]);
  await page.getByLabel('Your answer', { exact: true }).fill('Main line only.');
  expect(await drafts(page)).toHaveLength(1);
  await page.getByRole('button', { name: 'Send my answer' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sent to Ana');
  expect((await lastWrite()).body).toEqual({ answer: 'Main line only.' });
  expect(await drafts(page)).toEqual([]);
});

test('"Send it again with these words": the new words go with it, and a new suggestion opens', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(5));
  const words = page.getByLabel('The words, if you want to change them', { exact: true });
  await words.fill(`${await words.inputValue()}\nOnly the main line.`);
  await page.getByRole('button', { name: 'Send it again with these words' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  const w = await lastWrite();
  expect(w.body).toMatchObject({ changes: { body: expect.stringContaining('Only the main line.') } });
  await page.goto(SUG(5));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You took this back');
});

test('what happened to a suggestion: approved, rejected with the reason, taken back, run out', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(6));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ana approved it');
  await expect(main(page)).toContainText(/By Ana on [A-Z][a-z]{2}\s\d+,\s2026\. It's live\./);
  expect(await axe(page)).toEqual([]);
  await page.goto(SUG(13));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ana rejected it');
  await expect(page.getByRole('region', { name: 'The reason' })).toContainText('Already on the calendar page.');
  expect(await axe(page)).toEqual([]);
  await page.goto(SUG(15));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You took this back');
  await page.goto(SUG(17));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nobody decided within 7 days');
  await page.getByRole('button', { name: 'Send it again' }).click();
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(101)}$`));
  expect(await axe(page)).toEqual([]);
});

test('it was decided while the person had it open: nothing is sent, the words stay, and the page says so', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(8));
  await someoneElse(PR(8), 'decides');
  await page.getByRole('button', { name: 'Take it back' }).click();
  const note = page.getByRole('region', { name: 'It was decided while you had it open' });
  await expect(note).toBeVisible();
  await expect(note.locator('strong')).toBeFocused();
  await expect(main(page)).toContainText('Alex Example approved it'.replace('Alex Example', 'Alex Example'));
  expect(await axe(page)).toEqual([]);
});

test('the page moved while a question waited: the answer box is not offered; the words go to the suggest screen on the page as it is now', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await someoneElse(PR(5), 'moves');
  await page.goto(SUG(5));
  const note = page.getByRole('region', { name: 'The page changed after you wrote this' });
  await expect(note).toContainText('Nothing you wrote is lost. Suggest it again on the page as it is now.');
  await expect(page.getByRole('button', { name: 'Send my answer' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Suggest it again' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(45)}/suggest(\\?/start)?$`));
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue('Finance changed the limit on the 18th. Two customers were told the old one.');
  await expect(page.getByLabel('Where does this come from?', { exact: true })).toHaveValue('Depot meeting notes');
  expect(await writes()).toEqual([]);
});

test('one press is one send; a second post of the token says "may have been sent"; the answer lost after it went out is the same; Enter never sends', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(8));
  await page.getByRole('button', { name: 'Take it back' }).dblclick();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You took this back');
  expect(await writes()).toHaveLength(1);
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(8));
  const token = await page.locator('input[name=token]').inputValue();
  const post = () => page.request.post(`${SUG(8)}?/withdraw`, { form: { token, revision: '1' }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(), post()]);
  expect([a.status(), b.status()].sort()).toEqual([303, 503]);
  expect(await (a.status() === 503 ? a : b).text()).toContain('That may have been sent');
  expect(await writes()).toHaveLength(1);
  expect((await page.request.post(`${SUG(8)}?/withdraw`, { form: { token: 'nope' }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 })).status()).toBe(403);
  await setState({ shell: 'atlasmember' });
  await page.route('**/suggestion/**?/withdraw', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.goto(SUG(8));
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try sending again' })).toHaveCount(0);
  expect(await writes()).toHaveLength(1);
  await page.unroute('**/suggestion/**?/withdraw');
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  expect(await writes()).toHaveLength(1);
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(5));
  await page.getByLabel('Your answer', { exact: true }).fill('x');
  await page.getByLabel('Your answer', { exact: true }).press('Control+Enter');
  await page.waitForTimeout(200);
  expect(await writes()).toEqual([]);
});

test('with scripts off a send works, and Try sending again repeats the same button', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ shell: 'atlasmember', failMe: 2 });
  await page.goto(SUG(8));
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  expect(await writes()).toEqual([]);
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('You took this back');
  expect(await writes()).toHaveLength(1);
  await context.close();
});

test('a send the core refuses or loses says so, with the words kept', async ({ page }) => {
  for (const [write, name] of [['forbidden', 'Nyx refused it. Nothing was sent.'], ['down', 'That may have been sent'], ['gone', "That suggestion isn't there any more"]] as const) {
    await setState({ shell: 'atlasmember', write });
    await page.goto(SUG(5));
    await page.getByLabel('Your answer', { exact: true }).fill('Main line only.');
    await page.getByRole('button', { name: 'Send my answer' }).click();
    await expect(page.getByRole('region', { name })).toBeVisible();
    await expect(page.getByLabel('Your answer', { exact: true })).toHaveValue('Main line only.');
    expect(await drafts(page)).toHaveLength(1);
  }
  expect(await axe(page)).toEqual([]);
});

test('from 320 to 1280 wide nothing scrolls sideways, no console errors, and the main buttons are full width on a phone', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d|503)/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await setState({ shell: 'atlasmember' });
  for (const n of [8, 5, 6]) {
    await page.goto(SUG(n));
    for (const width of [320, 390, 699, 700, 768, 900, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await noSideways(page), `${n} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
  await page.goto(SUG(8));
  await page.setViewportSize({ width: 390, height: 900 });
  const btn = (await page.getByRole('link', { name: 'Back to Mine' }).boundingBox())!;
  expect(btn.width).toBeGreaterThan(300);
  expect(errors).toEqual([]);
  expect(await violations()).toEqual([]);
});

test('the owner is the page\'s owner, not whoever was asked: "until [they] or a curator", and "[owner] has been told"', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(19));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sent to Ana');
  await expect(main(page)).toContainText('until Alex Example or a curator approves it.');
  await setState({ shell: 'atlas' });
  await page.goto(SUG(18));
  await expect(main(page)).toContainText('Alex Example has been told.');
  await expect(main(page)).not.toContainText('Ana has been told');
});

test('an answer typed for one question is not kept for another: when the question changes the draft goes', async ({ page }) => {
  await setState({ shell: 'atlasmember' });
  await page.goto(SUG(5));
  await expect(page.locator('form[data-ready]')).toBeAttached();
  await page.getByLabel('Your answer', { exact: true }).fill('Main line only.');
  expect(await drafts(page)).toHaveLength(1);
  await page.reload();
  await expect(page.getByLabel('Your answer', { exact: true })).toHaveValue('Main line only.');
  await someoneElse(PR(5), 'asks');
  await page.reload();
  await expect(main(page)).toContainText('Which limit?');
  await expect(page.getByLabel('Your answer', { exact: true })).toHaveValue('');
  expect(await drafts(page)).toEqual([]);
});
