import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PAGE, coreLog, expect, noSideways, setState, tapTo, test, violations } from './helpers.ts';

test.beforeEach(() => setState());

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const go = async (page: Page, mine: string) => {
  await setState({ mine });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
};

test('Mine, arrived: the title, the private line, and the brief with its sources and parts in the spec words', async ({ page }) => {
  await go(page, 'arrived');
  await expect(main(page)).toContainText("Only you and your Claude can see what's here.");
  const brief = page.getByRole('region', { name: "Today's brief" });
  await expect(brief).toContainText('Tuesday, December 8, arrived 6:41 AM');
  for (const t of ['Mail, read up to 6:38 AM', 'Calendar, today and tomorrow', 'Chat messages, read up to 6:39 AM', 'Meetings failed: signed out.', 'Reconnect meetings'])
    await expect(brief).toContainText(t);
  for (const h of ['Needs you', 'Today', 'Changed since yesterday', 'Due in the next 48 hours']) await expect(brief.getByRole('heading', { name: h, exact: true })).toBeVisible();
  await expect(brief).toContainText('Copies the request. Paste it to Claude Code. This version stays in your history.');
  for (const h of ['Open items', 'Reviews waiting on you', 'Your suggestions', 'Recent pages']) await expect(page.getByRole('heading', { name: h, exact: true })).toBeVisible();
  await expect(main(page)).toContainText('Due today, from chat');
  await expect(main(page)).toContainText('Due today, from mail');
  await expect(main(page)).toContainText('Due Wed Dec 9');
  await expect(main(page)).not.toContainText('you added this');
  await expect(main(page)).toContainText('Lucinda Varga, sent yesterday');
  await expect(main(page)).toContainText('Credit note wording');
  await expect(main(page)).toContainText('Dov Pellegrin, sent Dec 4');
  await expect(main(page)).toContainText("By Odette Marsh on Dec 7. It's live.");
  await expect(main(page)).toContainText('"Does this cover display models?" Odette, Dec 7');
  await expect(main(page)).toContainText('"Already on the calendar page." Dov, Dec 4');
  for (const l of ['Approved', 'Question for you', 'Rejected']) await expect(main(page).getByText(l, { exact: true })).toBeVisible();
  await expect(main(page)).toContainText('Mine, changed yesterday');
  await expect(main(page)).toContainText('My team, changed Dec 4');
  // an open or withdrawn suggestion is not an outcome
  await expect(main(page)).not.toContainText('Still waiting one');
  await expect(main(page)).not.toContainText('Taken back one');
  // pages the person owns whose review date passed are not shown this slice
  await expect(main(page)).not.toContainText('An old page');
  expect(await axe(page)).toEqual([]);
});

test('links from the core are links only when they are https; otherwise plain text', async ({ page }) => {
  await go(page, 'arrived');
  await expect(page.getByRole('link', { name: 'mail, Mon 4:12 PM' })).toHaveAttribute('href', 'https://mail.example.test/m/1');
  await expect(page.getByRole('link', { name: 'chat, Dov Pellegrin, Mon 5:05 PM' })).toHaveAttribute('href', 'https://chat.example.test/c/3');
  await expect(main(page).getByText('chat, Mon 3:40 PM')).toBeVisible();
  await expect(page.getByRole('link', { name: 'chat, Mon 3:40 PM' })).toHaveCount(0);
  for (const a of await main(page).locator('a[href]').all()) expect(await a.getAttribute('href')).toMatch(/^(\/|https:\/\/)/);
});

test('what cannot work yet is left out, not drawn gray; the rest that waits for its slice is drawn and off, never a fake success', async ({ page }) => {
  await go(page, 'arrived');
  await expect(page.getByRole('button', { name: "Make today's brief now" })).toBeEnabled(); // it only copies: it works
  for (const name of ['Add an item', "Read Monday's brief"]) await expect(page.getByRole('button', { name })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reconnect meetings' })).toBeDisabled();
  const boxes = page.getByRole('checkbox');
  await expect(boxes).toHaveCount(3);
  for (const b of await boxes.all()) {
    await expect(b).toBeDisabled();
    await expect(b).not.toBeChecked();
  }
});

test('reading Mine only reads: the core saw GETs of /api/me and /api/start, and nothing that opens a brief; and no other cookie or header was sent on', async ({ page }) => {
  await go(page, 'arrived');
  await page.waitForLoadState('networkidle');
  await page.reload();
  await page.waitForLoadState('networkidle');
  const log = await coreLog();
  expect(log.length).toBeGreaterThan(1);
  expect(log.every((l) => l.startsWith('GET /api/'))).toBe(true);
  expect(new Set(log)).toEqual(new Set(['GET /api/me', 'GET /api/start']));
  expect(log.join('\n')).not.toMatch(/briefs/);
  expect(await violations()).toEqual([]);
});

test('a brief that arrived with some sources failed (partial) still shows what worked and what did not', async ({ page }) => {
  await go(page, 'partial');
  const brief = page.getByRole('region', { name: "Today's brief" });
  await expect(brief).toContainText('Mail, read up to 6:38 AM');
  await expect(brief).toContainText('Chat messages failed.');
  await expect(brief).toContainText('Meetings failed: signed out.');
  await expect(brief).toContainText('Files failed.'); // a source that arrived in part has no words of its own
  await expect(brief.getByRole('heading', { name: 'Today', exact: true })).toBeVisible();
  await expect(brief.getByRole('heading', { name: 'Needs you' })).toHaveCount(0);
});

test('a brief of today with no arrival time is still shown, its header the date alone', async ({ page }) => {
  await go(page, 'noarrival');
  const brief = page.getByRole('region', { name: "Today's brief" });
  await expect(brief.locator('header .meta')).toHaveText('Tuesday, December 8');
  await expect(brief).not.toContainText('arrived');
});

test('not arrived (due, and nothing saved): the words, today\'s date and the run; the button copies the request', async ({ page }) => {
  await go(page, 'notarrived');
  const card = page.getByRole('region', { name: "Today's brief hasn't arrived" });
  await expect(card).toContainText("Tuesday, December 8, due 6:37 AM, it's now 7:52 AM");
  await expect(card).toContainText("Your morning run started at 6:37 AM and ended at 6:44 AM without saving anything to Nyx. You didn't do anything wrong, and nothing was lost.");
  await expect(card.getByRole('button', { name: "Make today's brief now" })).toBeVisible();
  await expect(card.getByRole('link', { name: /^Read .*'s brief$/ })).toHaveCount(0); // no earlier brief is known here
  await expect(card).toContainText("The button copies the request. Paste it to Claude Code. If this happens two days running, check your morning run in Settings.");
  await expect(card.getByRole('link', { name: /Settings/ })).toHaveCount(0); // plain text until Settings has a Morning brief section
  await expect(card).toContainText('Making it now takes about three minutes.');
  const text = await card.innerText();
  expect(text.indexOf('Making it now takes about three minutes.')).toBeLessThan(text.indexOf("Make today's brief now"));
  await expect(page.getByText('arrived 6:41')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test("an old brief is never shown under today's date", async ({ page }) => {
  await go(page, 'stale');
  await expect(page.getByRole('region', { name: "Today's brief hasn't arrived" })).toBeVisible();
  await expect(main(page)).not.toContainText('arrived 6:41');
  await expect(main(page)).not.toContainText('Needs you');
  await expect(page.getByRole('link', { name: "Read Monday's brief" })).toBeVisible();
  // with no run told, the three-minutes line is still there, before the button
  await expect(main(page)).toContainText('Making it now takes about three minutes.');
  // the run of the old day is not told as today's
  await expect(main(page)).not.toContainText('Your morning run started');
});

test('the EMPTY state: nobody has had a brief yet (none_yet), so no card at all; not "hasn\'t arrived", and the rest of Mine is there', async ({ page }) => {
  await go(page, 'none');
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible(); // it has arrived; only then can an absence be proved
  await expect(main(page)).not.toContainText("hasn't arrived");
  await expect(main(page)).not.toContainText("Today's brief");
  await expect(page.getByRole('region', { name: /brief/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /brief/i })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /brief/i })).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
  // the core contradicting itself ("due" with no brief ever) is still the empty state: none_yet wins while has_had_brief is false
  await go(page, 'contradict');
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
  await expect(main(page)).not.toContainText("hasn't arrived");
});

test('a paused brief that has today\'s is shown (briefs by asking); a paused one with none of today has no card; the rest of Mine is there', async ({ page }) => {
  await go(page, 'paused');
  await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
  await expect(main(page)).toContainText('arrived 6:41 AM');
  await go(page, 'pausednone');
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible(); // it has arrived; only then can an absence be proved
  await expect(main(page)).not.toContainText("hasn't arrived");
  await expect(page.getByRole('region', { name: /brief/i })).toHaveCount(0);
});

for (const state of ['beforedue', 'dayoff', 'pausednone']) {
  test(`${state}: a brief that is not due is not late: no card at all, and no "hasn't arrived"`, async ({ page }) => {
    await go(page, state);
    await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
    await expect(main(page)).not.toContainText("hasn't arrived");
    await expect(main(page)).not.toContainText("Today's brief");
  });
}

test('a brief dated tomorrow is not today\'s; one from weeks ago neither: both are "hasn\'t arrived" when due', async ({ page }) => {
  for (const state of ['future', 'weeksold']) {
    await go(page, state);
    await expect(page.getByRole('region', { name: "Today's brief hasn't arrived" })).toBeVisible();
    await expect(main(page)).not.toContainText('arrived 6:41');
  }
});

test('a suggestion that expired says so, in words of ours, and has no button; a new page has its own page too', async ({ page }) => {
  await go(page, 'expired');
  await expect(main(page).getByText('Expired', { exact: true })).toHaveCount(2);
  await expect(main(page)).toContainText("Odette Marsh didn't decide within 7 days. Nothing changed.");
  await expect(main(page)).toContainText('Nobody decided within 7 days. Nothing changed.');
  // every suggestion opens its own page, a new page's too
  await expect(page.getByRole('link', { name: 'A new page nobody read' })).toHaveAttribute('href', /^\/suggestion\/[0-9a-f-]{36}$/);
});

test('a done item shows as done, with a tick drawn in borders (so it shows in forced colors too)', async ({ page }) => {
  await go(page, 'done');
  const first = page.getByRole('checkbox').first();
  await expect(first).toBeChecked();
  await expect(first).toBeDisabled();
  expect(await first.evaluate((e) => getComputedStyle(e, '::after').content)).not.toBe('none');
  expect(await first.evaluate((e) => getComputedStyle(e, '::after').borderRightWidth)).not.toBe('0px');
  await page.emulateMedia({ forcedColors: 'active' });
  const colors = await first.evaluate((e) => [getComputedStyle(e).borderTopColor, getComputedStyle(e, '::after').borderRightColor, getComputedStyle(e).backgroundColor]);
  expect(colors[0]).toBe(colors[1]); // the tick and the box are the same system color
  await expect(page.getByRole('checkbox').nth(1)).not.toBeChecked();
});

test('a new person with pages from an import: the count and a link to the newest, in place of "Nothing is saved here yet."', async ({ page }) => {
  await setState({ mine: 'newimported', shell: 'zero' });
  await page.goto('/');
  const card = page.getByRole('region', { name: /^Welcome/ });
  await expect(card.getByRole('link', { name: '12 pages from your import' })).toHaveAttribute('href', /^\/page\/[0-9a-f-]{36}$/);
  await expect(card).toContainText('12 pages from your import. Connect your Claude and answer its six questions there.');
  await expect(main(page)).not.toContainText('Nothing is saved here yet.');
  await expect(page.getByRole('link', { name: 'Set up Nyx' })).toHaveAttribute('href', '/setup');
  // the count with no page listed is said without a link; none in Mine, or a core without the field, is as it was
  await setState({ mine: 'newimportedone', shell: 'zero' });
  await page.goto('/');
  await expect(main(page)).toContainText('1 page from your import. Connect your Claude');
  await expect(page.getByRole('link', { name: /from your import/ })).toHaveCount(0);
  for (const s of ['newzero', 'new']) {
    await setState({ mine: s, shell: 'zero' });
    await page.goto('/');
    await expect(main(page), s).toContainText('Nothing is saved here yet.');
    await expect(main(page), s).not.toContainText('from your import');
  }
  await setState({ mine: 'newimported', shell: 'zero' });
  await page.goto('/');
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await noSideways(page)).toBeLessThanOrEqual(0);
});

test('a new person: welcome, the six-question line, what will live here, what can already be read', async ({ page }) => {
  await setState({ mine: 'new', shell: 'zero' });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Welcome, Tamsin' })).toBeVisible(); // the first word of the display name
  await expect(main(page)).toContainText('Set up takes about 12 minutes');
  await expect(main(page)).toContainText('Nothing is saved here yet. Connect your Claude and answer its six questions there. You check the answers here, and Nyx writes your first three pages and your first brief.');
  await expect(page.getByRole('link', { name: 'Set up Nyx' })).toHaveAttribute('href', '/setup'); // (the core picks the step)
  await expect(page.getByRole('button', { name: 'Set up Nyx' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'What will live here' })).toBeVisible();
  await expect(main(page)).toContainText("What needs you, what's on today and what changed, every workday at 6:37 AM.");
  await expect(page.getByRole('heading', { name: 'You can already read' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Dispatch, 14 pages' })).toHaveAttribute('href', '/team');
  await expect(page.getByRole('link', { name: 'Quillon Works, 86 pages' })).toHaveAttribute('href', '/company');
  await expect(main(page)).not.toContainText('Your suggestions');
  expect(await axe(page)).toEqual([]);
});

test('a new person whose morning run is off is not promised one, and one in no team or no company simply has no such line', async ({ page }) => {
  await go(page, 'newoff');
  await expect(main(page)).toContainText("What needs you, what's on today and what changed.");
  await expect(main(page)).not.toContainText('every workday');
  await go(page, 'newnoteam');
  await expect(page.getByRole('link', { name: 'Quillon Works, 86 pages' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Dispatch/ })).toHaveCount(0);
  await expect(page.getByText('My team', { exact: true })).toHaveCount(2); // only the shell's: side list and tabs have it, the welcome has not
});

test('empty sections: a waiting queue says so; empty suggestions and recent pages leave their panel out', async ({ page }) => {
  await go(page, 'empty');
  await expect(page.getByRole('region', { name: 'Reviews waiting on you' })).toContainText('Nothing is waiting on you');
  await expect(page.getByRole('heading', { name: 'Your suggestions' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Recent pages' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  expect(await axe(page)).toEqual([]);
});

test('loading: the shell shows at once with "Getting your pages" and still bars, and after 5 seconds "Still getting your pages"', async ({ page }) => {
  await setState({ mine: 'hang' });
  await page.clock.install();
  await page.goto('/', { waitUntil: 'commit' });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  await expect(page.getByRole('navigation', { name: 'Main' }).first()).toBeAttached();
  const status = page.getByRole('status').filter({ hasText: /pages$/ });
  await expect(status).toHaveText('Getting your pages');
  // the bars are still: nothing animates
  expect(await page.locator('.bars i').evaluateAll((els) => els.map((e) => getComputedStyle(e).animationName))).toEqual(['none', 'none', 'none']);
  await page.clock.fastForward(4900);
  await expect(status).toHaveText('Getting your pages');
  await page.clock.fastForward(200);
  await expect(status).toHaveText('Still getting your pages');
  await setState({ mine: 'arrived' }); // lets the held answer go
  await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
  // and what arrived is read out: the loading line was replaced, which a screen reader would not say on its own
  await expect(page.getByRole('status').filter({ hasText: 'Mine' })).toHaveText('Mine');
});

test('going to another page shows the same loading words with still bars, then "Still getting your pages", and the page when it comes', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
  await page.clock.install();
  await tapTo(page, PAGE(12));
  const status = page.getByRole('status').filter({ hasText: /pages$/ });
  await expect(status).toHaveText('Getting your pages');
  expect(await page.locator('.bars i').evaluateAll((els) => els.map((e) => getComputedStyle(e).animationName))).toEqual(['none', 'none', 'none']);
  await page.clock.fastForward(5200);
  await expect(status).toHaveText('Still getting your pages');
  await setState(); // lets the held answer go
  await expect(page.getByRole('heading', { level: 1, name: 'A page that is slow' })).toBeVisible();
});

test('a wrong shape from the core ends as "Something went wrong", never as a page that loads for ever', async ({ page }) => {
  for (const mine of ['baddue', 'nullsug', 'badstate', 'noparts']) {
    await setState({ mine });
    await page.goto('/');
    await expect(page.getByRole('status').filter({ hasText: 'Something went wrong' }), mine).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'Getting your pages' })).toHaveCount(0);
    await expect(main(page)).not.toContainText(/baddue|2026-12-8|Cannot|undefined/);
  }
  await setState({ shell: 'badzone' });
  const res = (await page.goto('/'))!;
  expect(res.status()).toBe(500);
  await expect(page.getByRole('main')).toHaveText('Something went wrong');
  await setState();
  const bad = (await page.goto(PAGE(13)))!;
  expect(bad.status()).toBe(500);
  await expect(page.getByRole('main')).toContainText('Something went wrong');
  await expect(page.getByRole('main')).not.toContainText(/yesterday|checked/);
});

test('odd but valid answers all draw: two sources of one kind, a kind we have no words for, an unknown part, repeated ids, empty titles, a title that turns its text around', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await go(page, 'weird');
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
  const brief = page.getByRole('region', { name: "Today's brief" });
  await expect(brief).toContainText('Mail, read up to 6:38 AM');
  await expect(brief).toContainText('Mail failed.');
  await expect(brief).toContainText('From a pigeon.'); // the text stays; only the unknown kind is not named
  await expect(brief).not.toContainText('Not a part');
  await expect(page.getByRole('link', { name: 'Phone cover over the break' })).toHaveCount(2);
  await expect(main(page)).toContainText('Mine, changed yesterday');
  // an empty title shows a plain word in its place (twice here: a recent page and a review)
  await expect(page.getByText('Untitled', { exact: true })).toHaveCount(2);
  // a title that turns text around is isolated, so it cannot reorder what is round it
  expect(await page.locator('bdi').filter({ hasText: 'Backwards' }).count()).toBe(1);
  await expect(page.getByRole('status')).toHaveText('Mine');
  expect(errors).toEqual([]);
});

test('repeated ids render too (a page of two reviews with one id)', async ({ page }) => {
  await go(page, 'dupids');
  await expect(page.getByRole('region', { name: 'Reviews waiting on you' }).getByRole('link', { name: 'Cracked pallets: who to call' })).toHaveCount(2);
});

test('more than we show is cut (20 items), and the screen says so', async ({ page }) => {
  await go(page, 'huge');
  await expect(main(page)).toContainText('More than this is not shown here.');
  await expect(page.getByRole('checkbox')).toHaveCount(20);
  await expect(page.getByRole('status')).toHaveText('Mine');
});

test('Mine with no access: a full load of /sign-in, with nothing of the person; with the core down, only our words', async ({ page }) => {
  await setState({ mine: 'forbidden' });
  await page.goto('/');
  await expect(page).toHaveURL(/\/sign-in\?return_to=%2F$/);
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await setState({ mine: 'unreachable' });
  await page.goto('/');
  await expect(page.getByRole('status').filter({ hasText: 'Nyx' })).toHaveText("Nyx can't be reached right now. Try again in a minute.");
});

test('a tab left open offline past midnight does not say "Today\'s brief hasn\'t arrived" about the day that has gone: no card, and no button or link that came with it', async ({ page, context }) => {
  await setState({ mine: 'stale' });
  await page.clock.install({ time: new Date('2026-12-08T07:52:00+09:00') });
  await page.goto('/');
  await expect(page.getByRole('region', { name: "Today's brief hasn't arrived" })).toBeVisible();
  await expect(page.getByRole('link', { name: "Read Monday's brief" })).toBeVisible();
  await context.setOffline(true);
  await page.clock.setFixedTime(new Date('2026-12-09T00:30:00+09:00'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('heading', { name: 'Open items' })).toBeVisible();
  await expect(page.getByRole('region', { name: /brief/i })).toHaveCount(0);
  await expect(main(page)).not.toContainText("hasn't arrived");
  await expect(page.getByRole('button', { name: "Make today's brief now" })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /^Read .*'s brief$/ })).toHaveCount(0);
});

test('a tab left open offline past midnight stops saying "today": dates, until the connection is back; then it loads again', async ({ page, context }) => {
  await page.clock.install({ time: new Date('2026-12-08T09:00:00+09:00') });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: "Today's brief" })).toBeVisible();
  await context.setOffline(true);
  await page.clock.setFixedTime(new Date('2026-12-09T00:30:00+09:00'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByRole('heading', { name: "Tuesday's brief" })).toBeVisible();
  await expect(page.getByRole('heading', { name: "Today's brief" })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Changed since Dec 7' })).toBeVisible();
  let loads = 0;
  page.on('load', () => loads++);
  await context.setOffline(false);
  void page.evaluate(() => window.dispatchEvent(new Event('online'))).catch(() => {}); // (the page loads again, so the call is cut off)
  await expect.poll(() => loads).toBe(1);
});

test('an open tab that comes back on a new day loads Mine again', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-08T09:00:00+09:00') });
  await page.goto('/');
  await expect(page.getByRole('region', { name: "Today's brief" })).toBeVisible();
  let loads = 0;
  page.on('load', () => loads++);
  await page.clock.setFixedTime(new Date('2026-12-08T23:00:00+09:00')); // the same day: nothing happens
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  expect(loads).toBe(0);
  await page.clock.setFixedTime(new Date('2026-12-09T00:30:00+09:00')); // a new day
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => loads).toBe(1);
});

test('a streamed answer that is 401 leaves by a full load of /sign-in, and Mine failing says only our words', async ({ page }) => {
  await setState({ mine: 'signedout' });
  await page.goto('/');
  await expect(page).toHaveURL(/\/sign-in\?return_to=%2F$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await setState({ mine: 'failed' });
  await page.goto('/');
  await expect(page.getByRole('status').filter({ hasText: 'Something went wrong' })).toBeVisible();
  await expect(main(page)).not.toContainText('secret');
});
