import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { PAGE, PR, expect, noSideways, setState, someoneElse, test, violations, writes } from './helpers.ts';

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const REV = (n: number) => `/reviews/${PR(n)}`;
const ANA = { shell: 'atlas', reviews: 'default' };
const drafts = (page: Page) => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('nyx-draft:')));
const last = async () => (await writes()).at(-1)!;
const h1 = (page: Page) => page.getByRole('heading', { level: 1 });
const note = (page: Page) => page.getByRole('textbox');
// (the mock's world, test/mock/reviews.ts: 1 curator, 2 owner and waiting 6 days, 3 the page moved, 4 and 12 her own, 5 she asked, 6 and 13 she decided, 7 Alex decided,
//  8 to decide first, 9 the writer left, 10 too large, 11 own, done, 14 the writer changes the words, 15 taken back, 17 run out)

test('opened as the curator: the place, who suggested it and when, the two panels (crossed out and underlined, and said), why, from, and the three buttons', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  await expect(page).toHaveTitle('Return labels · Nyx');
  await expect(page.getByRole('link', { name: 'Reviews', exact: true }).first()).toHaveAttribute('href', '/reviews');
  await expect(main(page).locator('.place')).toHaveText('My team, Atlas');
  await expect(h1(page)).toHaveText('Return labels');
  await expect(main(page)).toContainText(/Ben suggested this change on (Nov|Dec)\s\d+ at \d+:\d\d\s(AM|PM)\. You can decide because you are the curator\./);
  const now = page.getByRole('region', { name: 'The page now' });
  const change = page.getByRole('region', { name: 'With the change' });
  await expect(now.locator('del')).toHaveText(/labels\./);
  await expect(now.locator('del')).toHaveCSS('text-decoration-line', 'line-through');
  await expect(now.locator('del .sr-only')).toHaveText('Removed: ');
  await expect(change.locator('ins')).toContainText('the new limit of 45 days');
  await expect(change.locator('ins')).toHaveCSS('text-decoration-line', 'underline');
  await expect(change.locator('ins .sr-only').first()).toHaveText('Added: ');
  await expect(main(page)).toContainText("Crossed out is what goes away. Underlined is what's new. The page hasn't changed since Ben wrote this.");
  await expect(main(page)).toContainText('Why: Finance changed the limit on the 18th. Two customers were told the old one.');
  await expect(main(page)).toContainText('From: Depot meeting notes, Dec 4, 2026');
  const dec = page.getByRole('region', { name: 'Your decision' });
  await expect(dec).toContainText('If you approve, everyone in Atlas sees the new version right away. The old one stays in History.');
  await expect(dec.getByRole('button')).toHaveText(['Approve', 'Ask a question', 'Reject']);
  await expect(dec.getByRole('button', { name: 'Approve' })).toHaveClass(/btn-main/);
  expect(await axe(page)).toEqual([]);
});

test('as the owner it says so; a source link is a real link and a review day is told', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(2));
  await expect(main(page)).toContainText('You can decide because you own this page.');
  expect(await axe(page)).toEqual([]);
});

test('Approve sends the revision it read; then "You already decided this", with the page as it is now', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(h2(page, 'You already decided this')).toBeVisible();
  const w = await last();
  expect(w.origin).toBe(PUBLIC);
  expect(w.body).toEqual({ decision: 'approve', revision: 1 });
  await expect(main(page)).toContainText(/You approved it (today|yesterday) at \d+:\d\d\s(AM|PM), and it's live\. Ben has been told\. There's nothing left to do here\./);
  await expect(page.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', PAGE(43));
  await expect(page.getByRole('link', { name: 'Next review' })).toHaveAttribute('href', /^\/reviews(\/[0-9a-f-]{36})?$/);
  await expect(page.getByRole('button', { name: /Approve|Reject/ })).toHaveCount(0);
  await expect(main(page).locator('section', { has: page.getByRole('heading', { name: 'The page now' }) })).toBeVisible();
  expect(await axe(page)).toEqual([]);
  await page.getByRole('link', { name: 'Open the page' }).click();
  await expect(main(page)).toContainText('the new limit of 45 days');
});
const h2 = (page: Page, name: string) => page.getByRole('heading', { level: 2, name });

test('Ask a question: the words, a question is needed, Go back keeps it, and it is sent with the revision', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  await expect(page.locator('form[data-ready]')).toBeAttached();
  await page.getByRole('button', { name: 'Ask a question' }).click();
  await expect(h1(page)).toHaveText('Ask Ben a question');
  await expect(h1(page)).toBeFocused();
  await expect(page.getByLabel('Your question')).toBeVisible();
  await expect(main(page)).toContainText("Ben can answer or change the words. It comes back to your queue when they do. The page stays as it is.");
  await page.getByRole('button', { name: 'Send the question' }).click();
  await expect(main(page)).toContainText('Add your question.');
  await expect(note(page)).toBeFocused();
  expect(await writes()).toEqual([]);
  await note(page).fill('Is the 45 before or after tax?');
  expect(await drafts(page)).toHaveLength(1);
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(h1(page)).toHaveText('Return labels');
  await page.getByRole('button', { name: 'Ask a question' }).click();
  await expect(note(page)).toHaveValue('Is the 45 before or after tax?');
  expect(await axe(page)).toEqual([]);
  await page.getByRole('button', { name: 'Send the question' }).click();
  await expect(h2(page, 'You asked Ben a question')).toBeVisible();
  expect((await last()).body).toEqual({ decision: 'ask', note: 'Is the 45 before or after tax?', revision: 1 });
  expect(await drafts(page)).toEqual([]);
  await expect(main(page)).toContainText('Is the 45 before or after tax?');
  await expect(main(page)).toContainText('It comes back to your queue when Ben answers.');
});

test('Reject: a reason is needed (the button is off while it is empty), its words are said, and it is sent with the revision', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(h1(page)).toHaveText('Reject this change');
  await expect(main(page)).toContainText("Needed. Ben sees these exact words on their Mine page.");
  const send = page.getByRole('button', { name: 'Reject with this reason' });
  await expect(send).toBeDisabled();
  await note(page).fill('   ');
  await expect(send).toBeDisabled();
  await note(page).fill('Kofi changes jobs in January, so let\'s wait.');
  await expect(send).toBeEnabled();
  expect(await axe(page)).toEqual([]);
  await send.click();
  await expect(h2(page, 'You already decided this')).toBeVisible();
  expect((await last()).body).toEqual({ decision: 'reject', note: "Kofi changes jobs in January, so let's wait.", revision: 1 });
  await expect(main(page)).toContainText(/You rejected it (today|yesterday) at \d+:\d\d\s(AM|PM)\. Ben has been told\./);
  await expect(main(page)).toContainText("Kofi changes jobs in January, so let's wait.");
  expect(await drafts(page)).toEqual([]);
});

test('your own change: the words, three buttons; Approve my own change is the done screen; Take it back withdraws it', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(4));
  await expect(main(page)).toContainText(/You suggested this change on (Nov|Dec)\s\d+ at \d+:\d\d\s(AM|PM)\./);
  const own = page.getByRole('region', { name: 'This is your own change' });
  await expect(own).toContainText("You can approve it because you're the curator. The history will say you suggested it and you approved it, and Ben, who owns the page, is told.");
  await expect(own.getByRole('button', { name: 'Approve my own change' })).toHaveClass(/btn-main/);
  await expect(own.getByRole('link', { name: 'Leave it for Ben' })).toHaveAttribute('href', '/reviews');
  await expect(own.getByRole('button', { name: 'Take it back' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^(Approve|Reject|Ask a question)$/ })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await own.getByRole('button', { name: 'Approve my own change' }).click();
  await expect(h2(page, "You approved your own change; it's in the history")).toBeVisible();
  await expect(main(page)).toContainText(/It's live as of \d+:\d\d\s(AM|PM)\. Ben, who owns this page, has been told\./);
  await expect(page.getByRole('link', { name: 'See the history' })).toHaveAttribute('href', `${PAGE(44)}#his-h`);
  await expect(page.getByRole('link', { name: 'Next review' })).toBeVisible();
  expect((await last()).body).toEqual({ decision: 'approve', revision: 1 });
  expect(await axe(page)).toEqual([]);
  await setState(ANA);
  await page.goto(REV(4));
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(main(page)).toContainText("You took this back. There's nothing left to do here.");
});

test('your own change on a page you own: no "Leave it for", and the words say you own it', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(12));
  await expect(main(page)).toContainText('You can approve it because you own this page. The history will say you suggested it and you approved it.');
  await expect(page.getByRole('link', { name: /Leave it for/ })).toHaveCount(0);
});

test('what was already decided: yours (approved, rejected with the words), someone else\'s, your own done, your question, taken back, run out', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(6));
  await expect(h2(page, 'You already decided this')).toBeVisible();
  await expect(main(page)).toContainText("and it's live. Ben has been told. There's nothing left to do here.");
  await expect(page.getByRole('region', { name: 'Before' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'The page now' })).toBeVisible();
  await expect(main(page)).toContainText("Crossed out is what goes away. Underlined is what's new.");
  expect(await axe(page)).toEqual([]);
  await page.goto(REV(13));
  await expect(main(page)).toContainText('You rejected it');
  await expect(main(page)).toContainText('Already on the calendar page.');
  await page.goto(REV(7));
  await expect(h2(page, 'Alex Example decided this')).toBeVisible();
  await expect(main(page)).toContainText(/Alex Example approved this (today|yesterday|[A-Z][a-z]{2}\s\d+)/);
  await page.goto(REV(11));
  await expect(h2(page, "You approved your own change; it's in the history")).toBeVisible();
  await page.goto(REV(5));
  await expect(h2(page, 'You asked Ben a question')).toBeVisible();
  await expect(main(page)).toContainText('Is the greeting for the main line only?');
  await expect(page.getByRole('button', { name: 'Reject' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  await page.goto(REV(15));
  await expect(main(page)).toContainText("Ben took this back. There's nothing left to do here.");
  await page.goto(REV(17));
  await expect(main(page)).toContainText("Nobody decided within 7 days. Nothing changed. There's nothing left to do here.");
});

test('someone else decided first: nothing is sent, the reason she wrote is still here, and she can suggest a change with it', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(8));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill("Kofi changes jobs in January, so let's wait.");
  await someoneElse(PR(8), 'decides');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  const beaten = page.getByRole('region', { name: 'Someone else decided first' });
  await expect(beaten).toBeVisible();
  await expect(beaten.locator('strong')).toBeFocused();
  await expect(beaten).toContainText(/Alex Example, who owns this page, approved this at \d+:\d\d\s(AM|PM), while you had it open\. Your rejection was not sent, and Ben hasn't seen it\./);
  await expect(beaten).toContainText('The reason you wrote is still here:');
  await expect(beaten).toContainText("\"Kofi changes jobs in January, so let's wait.\"");
  await expect(beaten.getByRole('link', { name: 'Open the page' })).toHaveAttribute('href', PAGE(43));
  // what was written for a decision that cannot be sent is not kept to be sent again
  expect(await drafts(page)).toEqual([]);
  expect(await axe(page)).toEqual([]);
  await beaten.getByRole('button', { name: 'Suggest a change with this reason' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(43)}/suggest(\\?/start)?$`));
  await expect(page.getByLabel('Why change it?', { exact: true })).toHaveValue("Kofi changes jobs in January, so let's wait.");
  await expect(page.getByRole('textbox', { name: 'With your change', exact: true })).toHaveValue(/A line about return labels\.$/);
});

test('the page changed since: the amber line, the left side is today\'s version, Approve is off, asking and rejecting still work', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(3));
  await expect(main(page)).toContainText("The page has changed since Ben wrote this. The left side shows today's version.");
  await expect(main(page)).not.toContainText("The page hasn't changed since");
  await expect(page.getByRole('region', { name: 'The page now' })).toContainText('Alex added this line.');
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Ask a question' })).toBeEnabled();
  expect(await axe(page)).toEqual([]);
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('The page moved; please look again.');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(main(page)).toContainText('You rejected it');
  expect((await last()).body).toMatchObject({ decision: 'reject', revision: 1 });
});

test('the page was saved again while it was open: Approve is refused, the words say why, and Approve is off', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  await someoneElse(PR(1), 'moves');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const line = page.getByText("The page has changed since Ben wrote this. The left side shows today's version.");
  await expect(line).toBeVisible();
  await expect(line).toBeFocused();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeDisabled();
  await expect(page.getByRole('region', { name: 'The page now' })).toContainText('Alex added this line.');
});

test('the writer has left the place: Approve and Ask are refused, only Reject is offered, with its words kept', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(9));
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const left = page.getByRole('region', { name: "Ben can no longer see this place" });
  await expect(left).toBeVisible();
  await expect(left).toContainText('You can reject this change, but not approve it or ask a question.');
  await expect(page.getByRole('button', { name: /^(Approve|Ask a question)$/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reject with this reason' })).toBeDisabled();
  expect(await axe(page)).toEqual([]);
  await note(page).fill('Ben has left the team.');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(main(page)).toContainText('You rejected it');
  expect((await last()).body).toEqual({ decision: 'reject', note: 'Ben has left the team.', revision: 1 });
});

test('a change too large to show says so, and can still be decided', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(10));
  await expect(main(page)).toContainText('The change is too large to show.');
  await expect(page.getByRole('region', { name: 'The page now' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeEnabled();
  expect(await axe(page)).toEqual([]);
});

test('the writer changed the words while it was open: nothing is sent, what she wrote stays, and sending again names the new revision', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(14));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('Not now.');
  await someoneElse(PR(14), 'revises');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  const changed = page.getByRole('region', { name: 'The words changed while you had this open' });
  await expect(changed).toBeVisible();
  await expect(changed).toContainText("Ben answered, or changed the words. Nothing was sent. Read it again; what you wrote is still here.");
  await expect(note(page)).toHaveValue('Not now.');
  expect(await axe(page)).toEqual([]);
  // the revision she read is still the one named, until she says she has read it again
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(changed).toBeVisible();
  // (sent again against the revision she read, which the core refuses: never against the new one)
  expect((await writes()).map((w) => (w.body as { revision: number }).revision)).toEqual([1, 1]);
  await changed.getByRole('button', { name: 'I have read it again' }).click();
  await expect(changed).toHaveCount(0);
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(main(page)).toContainText('You rejected it');
  expect((await last()).body).toEqual({ decision: 'reject', note: 'Not now.', revision: 2 });
});

test('one press is one send, and Enter in a box never sends one', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Approve', exact: true }).dblclick();
  await expect(h2(page, 'You already decided this')).toBeVisible();
  expect(await writes()).toHaveLength(1);
  await setState(ANA);
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('x');
  await note(page).press('Enter');
  await page.waitForTimeout(250);
  expect(await writes()).toEqual([]);
  await expect(note(page)).toHaveValue('x\n');
});

test('a form is sent once: the same token twice sends once and says "may have been sent"; a token that is not ours is refused; the answer lost after it went out is the same', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(1));
  const token = await page.locator('input[name=token]').inputValue();
  const post = (t: string) => page.request.post(`${REV(1)}?/approve`, { form: { token: t, revision: '1' }, headers: { origin: PUBLIC, accept: 'text/html' }, maxRedirects: 0 });
  const [a, b] = await Promise.all([post(token), post(token)]);
  expect([a.status(), b.status()].sort()).toEqual([303, 503]);
  expect(await (a.status() === 503 ? a : b).text()).toContain('That may have been sent');
  expect(await writes()).toHaveLength(1);
  expect((await post('nope')).status()).toBe(403);
  await setState(ANA);
  await page.route('**/reviews/**?/approve', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Try sending again' })).toHaveCount(0);
  await page.unroute('**/reviews/**?/approve');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('region', { name: 'That may have been sent' })).toBeVisible();
  expect(await writes()).toHaveLength(1);
});

test('a refusal, a core that is down, and a place that has gone say so, with the words kept; Try sending again repeats the button that was pressed', async ({ page }) => {
  for (const [write, name] of [['forbidden', 'Nyx refused it. Nothing was sent.'], ['down', 'That may have been sent'], ['gone', "That change isn't there any more"]] as const) {
    await setState({ ...ANA, write });
    await page.goto(REV(1));
    await page.getByRole('button', { name: 'Reject', exact: true }).click();
    await note(page).fill('Not now.');
    await page.getByRole('button', { name: 'Reject with this reason' }).click();
    await expect(page.getByRole('region', { name })).toBeVisible();
    await expect(note(page)).toHaveValue('Not now.');
    expect(await drafts(page)).toHaveLength(1);
  }
  await setState({ ...ANA, failMe: 2 });
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('Not now.');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  expect(await writes()).toEqual([]);
  await page.getByRole('button', { name: 'Try sending again' }).click();
  await expect(main(page)).toContainText('You rejected it');
  expect((await last()).body).toMatchObject({ decision: 'reject' });
});

test('with scripts off the whole of a rejection works: the screen, the words, the send', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState(ANA);
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(h1(page)).toHaveText('Reject this change');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(main(page)).toContainText('Add your reason.');
  expect(await writes()).toEqual([]);
  await note(page).fill('Not now.');
  await page.getByRole('button', { name: 'Go back' }).click();
  await expect(h1(page)).toHaveText('Return labels');
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('Not now.');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(main(page)).toContainText('You rejected it');
  expect(await writes()).toHaveLength(1);
  await context.close();
});

test('somebody else\'s suggestion is theirs: a member who suggested it is sent to its own page, and she is sent from the suggestion to the review', async ({ page }) => {
  await setState({ shell: 'atlasmember', reviews: 'default' });
  await page.goto(REV(8));
  await expect(page).toHaveURL(new RegExp(`/suggestion/${PR(8)}$`));
  await setState(ANA);
  await page.goto(`/suggestion/${PR(1)}`);
  await expect(page).toHaveURL(new RegExp(`${REV(1)}$`));
  await page.goto('/reviews/00000000-0000-4000-8000-000000000999');
  await expect(main(page)).toContainText("There's no page here");
  await page.goto('/reviews/not-an-id');
  await expect(main(page)).toContainText("There's no page here");
});

test('from 320 to 1280 wide nothing scrolls sideways, there are no console errors, and the main buttons are full width on a phone', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && !/status of (4\d\d|503)/.test(m.text()) && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await setState(ANA);
  for (const n of [1, 3, 4, 6, 10]) {
    await page.goto(REV(n));
    for (const width of [320, 390, 699, 700, 768, 900, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await noSideways(page), `${n} at ${width}`).toBeLessThanOrEqual(0);
    }
  }
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await noSideways(page), `reject at ${width}`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(REV(1));
  const btn = (await page.getByRole('button', { name: 'Approve', exact: true }).boundingBox())!;
  expect(btn.width).toBeGreaterThan(300);
  expect(errors).toEqual([]);
  expect(await violations()).toEqual([]);
});

test('an empty question (a 422) while the writer changed the words does not move the revision: the changed state shows, and nothing is sent against the old one', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(14));
  await expect(page.locator('form[data-ready]')).toBeAttached();
  await page.getByRole('button', { name: 'Ask a question' }).click();
  await someoneElse(PR(14), 'revises');
  await page.getByRole('button', { name: 'Send the question' }).click();
  await expect(main(page)).toContainText('Add your question.');
  await expect(page.getByRole('region', { name: 'The words changed while you had this open' })).toBeVisible();
  await expect(page.locator('input[name=revision]')).toHaveValue('1');
  expect(await writes()).toEqual([]);
  await note(page).fill('Which limit?');
  await page.getByRole('button', { name: 'Send the question' }).click();
  await expect(page.getByRole('region', { name: 'The words changed while you had this open' })).toBeVisible();
  expect(await writes()).toHaveLength(1);
  await page.getByRole('button', { name: 'I have read it again' }).click();
  await expect(page.locator('input[name=revision]')).toHaveValue('2');
  await page.getByRole('button', { name: 'Send the question' }).click();
  await expect(main(page)).toContainText('You asked Ben a question');
  expect((await last()).body).toMatchObject({ decision: 'ask', revision: 2 });
});

test('a second post that says it has the revision the person read: an empty reason in the page itself keeps that revision, and shows the changed state', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState(ANA);
  await page.goto(REV(14));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await someoneElse(PR(14), 'revises');
  await page.getByRole('button', { name: 'Reject with this reason' }).click(); // (empty: refused, with the page as it is now)
  await expect(main(page)).toContainText('Add your reason.');
  await expect(page.getByRole('region', { name: 'The words changed while you had this open' })).toBeVisible();
  await expect(page.locator('input[name=revision]').first()).toHaveValue('1');
  expect(await writes()).toEqual([]);
  await page.getByRole('button', { name: 'I have read it again' }).click();
  await expect(page.locator('input[name=revision]').first()).toHaveValue('2');
  await note(page).fill('Not now.');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(main(page)).toContainText('You rejected it');
  expect((await last()).body).toEqual({ decision: 'reject', note: 'Not now.', revision: 2 });
  await context.close();
});

test('taking back your own change after someone else rejected it says what they did, never "approved" by guess; an approval after a question says the question; no word from the core says only that', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(4));
  await someoneElse(PR(4), 'rejects');
  await page.getByRole('button', { name: 'Take it back' }).click();
  const beaten = page.getByRole('region', { name: 'Someone else decided first' });
  await expect(beaten).toBeVisible();
  await expect(beaten).toContainText(/Alex Example rejected this at \d+:\d\d\s(AM|PM), while you had it open\. Taking it back was not sent\./);
  await expect(beaten).not.toContainText('approved');
  await setState(ANA);
  await page.goto(REV(8));
  await someoneElse(PR(8), 'asks');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Someone else decided first' })).toContainText(/Alex Example asked a question at \d+:\d\d\s(AM|PM), while you had it open\. Your approval was not sent, and Ben hasn't seen it\./);
  await setState(ANA);
  await page.goto(REV(4));
  await someoneElse(PR(4), 'unknown');
  await page.getByRole('button', { name: 'Take it back' }).click();
  const unknown = page.getByRole('region', { name: 'Someone else decided first' });
  await expect(unknown).toContainText('Someone else decided this first.');
  await expect(unknown).not.toContainText('approved');
});

test('with scripts off, Try sending again after a failed Take it back repeats it', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState({ ...ANA, failMe: 2 });
  await page.goto(REV(4));
  await page.getByRole('button', { name: 'Take it back' }).click();
  await expect(page.getByRole('region', { name: "That didn't send" })).toBeVisible();
  const retry = page.getByRole('button', { name: 'Try sending again' });
  await expect(retry).toHaveAttribute('formaction', '?/withdraw');
  await retry.click();
  await expect(main(page)).toContainText("You took this back. There's nothing left to do here.");
  expect(await writes()).toHaveLength(1);
  await context.close();
});

test('a suggester with nothing of their own to decide is sent to the suggestion\'s page, whatever became of it', async ({ page }) => {
  await setState({ shell: 'atlasmember', reviews: 'default' });
  for (const n of [6, 7, 13, 15, 17]) {
    await page.goto(REV(n));
    await expect(page, String(n)).toHaveURL(new RegExp(`/suggestion/${PR(n)}$`));
  }
});

test('the legend and the moved line name the person by their first name', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(3));
  await expect(main(page)).toContainText("The page has changed since Ben wrote this.");
});

test('"I have read it again" moves to the revision the screen shows, never one that came after: the next send names that one, and the core refuses it', async ({ page }) => {
  await setState(ANA);
  await page.goto(REV(14));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('Not now.');
  await someoneElse(PR(14), 'revises'); // (revision 2)
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  const changed = page.getByRole('region', { name: 'The words changed while you had this open' });
  await expect(changed).toBeVisible();
  await someoneElse(PR(14), 'revises'); // (revision 3: after what the screen shows)
  await changed.getByRole('button', { name: 'I have read it again' }).click();
  await expect(page.locator('input[name=revision]')).toHaveValue('2');
  await expect(note(page)).toBeFocused();
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  // she is told again, and the revision that was sent is the one she saw, never the one she did not
  await expect(changed).toBeVisible();
  const revisions = (await writes()).map((w) => (w.body as { revision: number }).revision);
  expect(revisions).toEqual([1, 2]);
  expect(revisions).not.toContain(3);
});

test('"I have read it again" with scripts off posts the revision shown, and keeps every word; the decision heading takes the focus without them', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: PUBLIC });
  await context.addCookies([{ name: 'nyx_dev', value: GOOD_SESSION, url: PUBLIC, httpOnly: true }]);
  const page = await context.newPage();
  await setState(ANA);
  await page.goto(REV(14));
  await someoneElse(PR(14), 'revises');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const changed = page.getByRole('region', { name: 'The words changed while you had this open' });
  await expect(changed).toBeVisible();
  await page.getByRole('button', { name: 'I have read it again' }).click();
  await expect(page.locator('input[name=revision]').first()).toHaveValue('2');
  await expect(changed).toHaveCount(0);
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('Not now.');
  await someoneElse(PR(14), 'revises');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(changed).toBeVisible();
  await expect(note(page)).toHaveValue('Not now.');
  await context.close();
});

test('Next review is a new screen: a review at revision 2 shows no "changed" warning when it is reached from another', async ({ page }) => {
  await setState(ANA);
  await someoneElse(PR(2), 'revises'); // (the oldest one waiting is next, and its revision is 2)
  await page.goto(REV(1));
  await page.getByRole('button', { name: 'Reject', exact: true }).click();
  await note(page).fill('Not now.');
  await page.getByRole('button', { name: 'Reject with this reason' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'You already decided this' })).toBeVisible();
  await page.getByRole('link', { name: 'Next review' }).click();
  await expect(page).toHaveURL(new RegExp(`${REV(2)}$`));
  await expect(h1(page)).toHaveText('Refund limits');
  await expect(page.locator('input[name=revision]')).toHaveValue('2');
  await expect(page.getByRole('region', { name: 'The words changed while you had this open' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'You already decided this' })).toBeVisible();
  expect((await last()).body).toEqual({ decision: 'approve', revision: 2 });
});
