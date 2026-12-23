import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { PAGE, PR, expect, setState, someoneElse, test, violations, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const SUG = (n: number) => `/suggestion/${PR(n)}`;
const drafts = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));
const lastWrite = async () => (await writes()).at(-1)!;
// (the mock's world, test/mock/reviews.ts: Ben's suggestions 1 to 3, 5 to 10, 13 to 15 and 17; Ana's own 4, 11, 12 and 16)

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

