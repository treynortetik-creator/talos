import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { expect, setState, test, violations } from './helpers.ts';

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

test('Mine with no access: a full load of /sign-in, with nothing of the person; with the core down, only our words', async ({ page }) => {
  await setState({ mine: 'forbidden' });
  await page.goto('/');
  await expect(page).toHaveURL(/\/sign-in\?return_to=%2F$/);
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await setState({ mine: 'unreachable' });
  await page.goto('/');
  await expect(page.getByRole('status').filter({ hasText: 'Nyx' })).toHaveText("Nyx can't be reached right now. Try again in a minute.");
});

