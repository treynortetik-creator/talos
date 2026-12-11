import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { copiedTexts, copyAsked, coreLog, expect, fakeClipboard, frozenClock, noSideways, plain, selectedText, setState, setupAsks, tabIs, tapTo, test } from './helpers.ts';

test.beforeEach(() => setState());

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const WIDTHS = [320, 390, 699, 700, 768, 820, 900, 1024, 1280];
const LINES = ['claude mcp add --transport http --scope user nyx https://nyx.example.test/mcp', 'claude mcp login nyx'];
const status = (page: Page) => page.getByRole('status');

/** Opens a set-up screen with the core in a state, a clipboard that records, and (unless asked not to) a clock that stands still. */
async function open(page: Page, path: string, setup: string, o: { clipboard?: 'ok' | 'reject' | 'throw' | 'none'; frozen?: boolean } = {}): Promise<void> {
  await setState({ setup });
  await fakeClipboard(page, o.clipboard ?? 'ok');
  if (o.frozen !== false) await frozenClock(page);
  await page.goto(path);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.waitForLoadState('networkidle'); // a tap before this would be a plain page load
}

const SCREENS: [string, string][] = [
  ['/setup/connect', 'notconnected'], ['/setup/connect', 'oneline'], ['/setup/connect', 'manylines'], ['/setup/connect', 'longlines'], ['/setup/connect', 'connected'], ['/setup/connect', 'nosources'],
  ['/setup/questions', 'connected'], ['/setup/questions', 'asking3'], ['/setup/questions', 'paused3'],
  ['/setup/check', 'ready'], ['/setup/check', 'missing'], ['/setup/check', 'hostile'],
  ['/setup/done', 'done'], ['/setup/done', 'donearrived'], ['/setup/done', 'donehostile'],
  ['/setup/not-ready', 'notready'],
];

for (const [path, setup] of SCREENS) {
  test(`${path} (${setup}): one main, one h1, a title, no sideways scroll from 320 to 1280, axe clean, no console error, only this site`, async ({ page, baseURL }) => {
    const errors: string[] = [];
    const hosts = new Set<string>();
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => hosts.add(new URL(r.url()).origin));
    await open(page, path, setup, { frozen: false }); // (axe waits on timers: the clock runs)
    await expect(main(page)).toHaveCount(1);
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page).toHaveTitle(/ · Nyx$/);
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `${path} at ${width}`).toBeLessThanOrEqual(0);
    }
    expect(await axe(page)).toEqual([]);
    expect(errors).toEqual([]);
    expect([...hosts]).toEqual([baseURL]);
  });
}

test('set-up pages have no side list and no tabs: the brand, the steps line, and a column no wider than 760', async ({ page }) => {
  for (const [path, setup, step] of [['/setup/connect', 'notconnected', '1. Connect'], ['/setup/questions', 'connected', '2. Questions'], ['/setup/check', 'ready', '3. Check']] as const) {
    await open(page, path, setup);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(page.getByRole('navigation'), path).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Mine', exact: true }), path).toHaveCount(0);
    await expect(page.locator('header').getByText('Nyx', { exact: true }), path).toBeVisible();
    const steps = page.getByRole('list', { name: 'Set-up steps' });
    // (a step that has been passed is also said to a screen reader as done)
    expect((await steps.getByRole('listitem').allInnerTexts()).map((t) => t.replace(/\s*, done$/, '')), path).toEqual(['1. Connect', '2. Questions', '3. Check']);
    await expect(steps.locator('[aria-current="step"]'), path).toHaveText(step);
    const w = (await steps.boundingBox())!.width;
    expect(w, path).toBeLessThanOrEqual(760);
    expect(w, path).toBeGreaterThan(600);
    const h1 = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    expect(h1.x + h1.width, path).toBeLessThanOrEqual((await steps.boundingBox())!.x + 760 + 1);
  }
});

test.describe('step 1, connect', () => {
  test('the words of the notes: the title, three numbered steps, the terminal lines in a block with one button, the note, the chat address, and what moves it on', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connect Claude Code');
    const steps = page.getByRole('list').filter({ hasText: 'Open your terminal' });
    await expect(steps.getByRole('listitem')).toHaveCount(3);
    await expect(steps.getByRole('listitem').nth(0)).toContainText('Open your terminal, paste this and press Enter.');
    await expect(steps.getByRole('listitem').nth(1)).toHaveText(/Your browser opens\. Sign in to Nyx and approve\./);
    await expect(steps.getByRole('listitem').nth(2)).toHaveText(/Open Claude Code and say Set up Nyx\./);
    // the lines: exactly as given, in order, one block, one button
    const block = steps.getByRole('listitem').nth(0).locator('pre');
    expect(await block.innerText()).toBe(LINES.join('\n'));
    await expect(steps.getByRole('listitem').nth(0).getByRole('button')).toHaveCount(1);
    await expect(main(page)).toContainText("Nyx works best in Claude Code, where your agent looks things up for you. In Claude's chat you can ask Nyx directly, but it won't look by itself.");
    await expect(main(page)).toContainText("Using Claude's chat instead? On some company accounts only an admin can add Nyx there. If you can: Settings, then Connectors, then Add, and paste this address.");
    await expect(main(page).locator('pre').last()).toHaveText('https://nyx.example.test/mcp');
    await expect(main(page)).toContainText('This page moves on by itself when Claude is connected.');
    await expect(page.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/');
    // the old one-button step is gone
    for (const gone of ['Connect to Claude', 'Try connecting again', "If the button doesn't work"]) await expect(main(page)).not.toContainText(gone);
    await expect(page.getByRole('button', { name: /connect/i })).toHaveCount(0);
  });

  test('the note about Claude Code is a plain note: not a warning box', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    const note = main(page).getByText(/^Nyx works best in Claude Code/);
    await expect(note).toBeVisible();
    expect(await note.evaluate((e) => e.closest('.note') === null)).toBe(true);
  });

  for (const [setup, lines] of [['oneline', [LINES[0]]], ['manylines', null], ['longlines', null]] as const)
    test(`${setup}: the block holds the core's lines whole, in order, and the button copies exactly them joined by new lines, none at the end`, async ({ page }) => {
      await open(page, '/setup/connect', setup);
      const block = main(page).locator('pre').first();
      const shown = await block.innerText();
      if (lines) expect(shown).toBe(lines.join('\n'));
      const button = main(page).getByRole('button', { name: /^Copy the terminal lines$/ });
      await button.click();
      const copied = await copiedTexts(page);
      expect(copied).toHaveLength(1);
      expect(copied[0]).toBe(shown);
      expect(copied[0]?.endsWith('\n')).toBe(false);
      if (setup === 'manylines') expect(copied[0]?.split('\n')).toEqual([LINES[0], 'claude plugin marketplace add example-market/nyx-plugins', 'claude plugin install nyx@example-market', LINES[1]]);
      // the login line is last: it waits for the browser and can swallow what comes after it (the core says so by the order it sends them)
      if (setup !== 'oneline') expect(copied[0]?.split('\n').pop()).toBe('claude mcp login nyx');
      expect(await copyAsked(page)).not.toContain(false);
    });

  test('the address is copied too, by its own button, exactly; both buttons say "Copied" for 3 seconds, in the button and in the one live region', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    const lines = main(page).getByRole('button', { name: 'Copy the terminal lines' });
    const address = main(page).getByRole('button', { name: 'Copy the address' });
    await address.click();
    expect(await copiedTexts(page)).toEqual(['https://nyx.example.test/mcp']);
    await expect(main(page).getByRole('button', { name: 'Copied' })).toHaveCount(1);
    await expect(status(page)).toHaveText('Copied');
    await page.clock.fastForward(2900);
    await expect(status(page)).toHaveText('Copied');
    await page.clock.fastForward(200);
    await expect(status(page)).toHaveText('');
    await expect(address).toHaveText(/^Copy/);
    await lines.click();
    expect((await copiedTexts(page)).at(-1)).toBe(LINES.join('\n'));
    await expect(status(page)).toHaveCount(1);
  });

  test('when copying fails the lines are selected so they can be copied by hand, and it never says "Copied"', async ({ page }) => {
    for (const mode of ['reject', 'none'] as const) {
      await open(page, '/setup/connect', 'notconnected', { clipboard: mode });
      await main(page).getByRole('button', { name: 'Copy the terminal lines' }).click();
      await expect.poll(() => selectedText(page)).toBe(LINES.join('\n'));
      await expect(main(page).getByText('Copied', { exact: true })).toHaveCount(0);
      await expect(status(page)).not.toHaveText('Copied');
    }
  });

  test('long lines wrap: a line that is one very long word never makes a sideways scroll, even at 320', async ({ page }) => {
    await open(page, '/setup/connect', 'longlines');
    await page.setViewportSize({ width: 320, height: 800 });
    expect(await noSideways(page)).toBeLessThanOrEqual(0);
    const pre = main(page).locator('pre').first();
    expect(await pre.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    expect(await pre.innerText()).toContain('a'.repeat(400));
  });

  test('"That didn\'t connect" comes only after a copy, 2 minutes with no connection; it has no button; it stays until Claude is connected', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    // no copy, no note, however long
    await page.clock.fastForward(130_000);
    await expect(main(page)).not.toContainText("That didn't connect");
    await main(page).getByRole('button', { name: 'Copy the terminal lines' }).click();
    await page.clock.fastForward(119_000);
    await expect(main(page)).not.toContainText("That didn't connect");
    await page.clock.fastForward(1_100);
    const note = main(page).locator('.note');
    await expect(note).toContainText("That didn't connect");
    await expect(note).toContainText("Nyx hasn't heard from Claude Code yet. Paste the lines again, and sign in when your browser opens.");
    await expect(note.getByRole('button')).toHaveCount(0);
    await expect(main(page).getByRole('button', { name: /try connecting again/i })).toHaveCount(0);
    expect((await note.evaluate((e) => getComputedStyle(e).backgroundColor)) !== 'rgba(0, 0, 0, 0)').toBe(true);
    await expect(status(page)).toHaveText(/That didn't connect/);
    await page.clock.resume(); // (axe waits on timers)
    expect(await axe(page)).toEqual([]);
    await page.clock.pauseAt(new Date('2026-12-08T09:30:00+09:00'));
    // and when Claude connects the page changes in place and the note goes
    await setState({ setup: 'connected' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('main').getByText('Claude is connected')).toBeVisible();
    await expect(main(page)).not.toContainText("That didn't connect");
    // the failure leaves the live region: it says what is true now
    await expect(status(page)).toHaveText('Claude is connected');
  });

  test('the 2 minutes begin again if the connection drops: a connection that came and went is not a failure at once', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    await main(page).getByRole('button', { name: 'Copy the terminal lines' }).click();
    await page.clock.fastForward(100_000);
    await setState({ setup: 'connected' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('That part is done. Check what it can read, then carry on.');
    await setState({ setup: 'notconnected' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connect Claude Code');
    await page.clock.fastForward(119_000); // (more than 2 minutes since the copy, but not since the drop)
    await expect(main(page)).not.toContainText("That didn't connect");
    await page.clock.fastForward(1_100);
    await expect(main(page)).toContainText("That didn't connect");
  });

  test('when Claude connects, the live region says so and the focus moves to the content (the page changed under the person)', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    await setState({ setup: 'connected' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('That part is done. Check what it can read, then carry on.');
    await expect(status(page)).toHaveText('Claude is connected');
    await expect(page.locator('#content')).toBeFocused();
  });

  test('opened already connected, nothing is said or moved (only a change is)', async ({ page }) => {
    await open(page, '/setup/connect', 'connected');
    await expect(status(page)).toHaveText('');
    await expect(page.locator('#content')).not.toBeFocused();
  });

  test('two copy buttons: the first one\'s 3 seconds do not take "Copied" from the second', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    const address = main(page).getByRole('button', { name: 'Copy the address' });
    await address.click();
    await page.clock.fastForward(2_000);
    await main(page).getByRole('button', { name: 'Copy the terminal lines' }).click();
    await page.clock.fastForward(1_100); // the first one's 3 seconds are over
    await expect(main(page).getByRole('button', { name: 'Copied' })).toHaveCount(1);
    await expect(status(page)).toHaveText('Copied');
    await page.clock.fastForward(2_000); // the second one's are over
    await expect(main(page).getByRole('button', { name: 'Copied' })).toHaveCount(0);
    await expect(status(page)).toHaveText('');
  });

  test('it moves on by itself when Claude is connected: the same page, in place, no new page load', async ({ page }) => {
    await open(page, '/setup/connect', 'notconnected');
    let loads = 0;
    page.on('load', () => loads++);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connect Claude Code');
    await setState({ setup: 'connected' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('That part is done. Check what it can read, then carry on.');
    expect(loads).toBe(0);
    expect(new URL(page.url()).pathname).toBe('/setup/connect');
    await expect(status(page)).toHaveCount(1);
  });

  test('connected: the spec\'s words, who is signed in and when, what it can read in the order of the screen, Next and Finish later; nothing that does nothing', async ({ page }) => {
    await open(page, '/setup/connect', 'connected');
    // the spec has no title on this screen: its first line is the heading
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('That part is done. Check what it can read, then carry on.');
    await expect(main(page)).not.toContainText('Connect Nyx to your Claude');
    const note = main(page).locator('.note');
    await expect(note).toContainText('Claude is connected');
    await expect(note).toContainText('Signed in as Tamsin Okafor');
    expect(plain(await note.innerText())).toContain('9:02 AM');
    const read = page.getByRole('region', { name: 'What your Claude can read' });
    await expect(read).toContainText('You turn these on in Claude. The more it can read, the more the brief covers. Nyx itself never sees your mail or messages.');
    const rows = read.getByRole('listitem');
    expect((await rows.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim())).toEqual(['Mail On', 'Calendar On', 'Files On', 'Chat messages Off', 'Meetings Off']);
    await expect(page.getByRole('link', { name: 'Next' })).toHaveAttribute('href', '/setup/questions');
    await expect(page.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/');
    // no way to turn anything on from here (that happens in Claude, and a button that does nothing is not drawn)
    await expect(page.getByRole('button')).toHaveCount(0);
    await expect(main(page)).not.toContainText('Turn on more in Claude');
    // the terminal lines are not shown any more
    await expect(main(page).locator('pre')).toHaveCount(0);
  });

  test('connected before the assistant said what it can read: no rows, nothing is guessed to be off', async ({ page }) => {
    await open(page, '/setup/connect', 'nosources');
    const read = page.getByRole('region', { name: 'What your Claude can read' });
    await expect(read).toBeVisible();
    await expect(read.getByRole('listitem')).toHaveCount(0);
    await expect(read).not.toContainText('Off');
    await expect(read).toContainText('Nothing turned on yet.');
    await expect(page.getByRole('link', { name: 'Next' })).toBeVisible();
  });

  test('Next goes to step 2 by a move inside the app', async ({ page }) => {
    await open(page, '/setup/connect', 'connected', { frozen: false }); // (a move inside the app waits on timers too)
    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page).toHaveURL(/\/setup\/questions$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Say "Set up Nyx" to Claude');
  });
});

test.describe('step 2, questions', () => {
  test('the notes\' words, one button that copies "Set up Nyx" and nothing that opens Claude, and six questions in our words, none answered', async ({ page }) => {
    await open(page, '/setup/questions', 'connected');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Say "Set up Nyx" to Claude');
    await expect(main(page)).toContainText('It asks six questions; this page fills in as you answer.');
    const copy = page.getByRole('button');
    await expect(copy).toHaveCount(1);
    await expect(copy).toHaveText('Copy Set up Nyx');
    for (const gone of ['Open Claude', 'Back to Claude']) await expect(main(page)).not.toContainText(gone);
    await expect(main(page).getByRole('link', { name: /claude/i })).toHaveCount(0);
    await expect(page.locator('a[href^="http"]')).toHaveCount(0);
    await copy.click();
    expect(await copiedTexts(page)).toEqual(['Set up Nyx']);
    await expect(copy).toHaveText('Copied');
    await expect(status(page)).toHaveText('Copied');
    await page.clock.fastForward(3_100);
    await expect(copy).toHaveText('Copy Set up Nyx');
    await expect(page.getByRole('heading', { name: '0 of 6 answered' })).toBeVisible();
    const rows = page.getByRole('list').filter({ hasText: 'What to call your Claude' }).getByRole('listitem');
    expect((await rows.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim())).toEqual([
      '1 What to call your Claude, and how it should talk Not yet',
      '2 What you really do, and who is on your team Not yet',
      '3 What to take off your plate Not yet',
      '4 What it must never do Not yet',
      '5 Your hours, and when you want the brief Not yet',
      '6 Three things you are working on Not yet',
    ]);
    await expect(main(page)).toContainText("Nothing is saved until you've checked your answers on the next page.");
    await expect(page.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/');
    await expect(main(page)).not.toContainText('Nothing new for 10 minutes');
    expect(await page.getByText('What to call the assistant').count(), "the core's own words for a question are never shown").toBe(0);
  });

  test('the list fills in as it is answered: ticks and times, the one being asked, the ones not yet', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    await expect(page.getByRole('heading', { name: '3 of 6 answered' })).toBeVisible();
    const rows = page.getByRole('list').filter({ hasText: 'What to call your Claude' }).getByRole('listitem');
    expect((await rows.allInnerTexts()).map((t) => plain(t.replace(/\s+/g, ' ').trim()))).toEqual([
      'What to call your Claude, and how it should talk Answered 9:05 AM',
      'What you really do, and who is on your team Answered 9:07 AM',
      'What to take off your plate Answered 9:08 AM',
      '4 What it must never do Claude is asking this now',
      '5 Your hours, and when you want the brief Not yet',
      '6 Three things you are working on Not yet',
    ]);
    // the answered ones wear a tick (an icon in place of the number)
    await expect(rows.nth(0).locator('svg')).toHaveCount(1);
    await expect(rows.nth(3).locator('svg')).toHaveCount(0);
    await setState({ setup: 'asking1' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { name: '1 of 6 answered' })).toBeVisible();
    await expect(rows.nth(1)).toContainText('Claude is asking this now');
  });

  test('"Nothing new for 10 minutes" is amber, says how many answers are kept, and goes when something new comes', async ({ page }) => {
    await open(page, '/setup/questions', 'paused3');
    const note = main(page).locator('.note');
    await expect(note).toContainText('Nothing new for 10 minutes');
    await expect(note).toContainText('Your 3 answers are kept. Go back to that chat with Claude and say "carry on with Nyx".');
    await expect(note).toHaveClass(/note-amber/);
    await setState({ setup: 'asking3' });
    await page.clock.fastForward(3_100);
    await expect(main(page)).not.toContainText('Nothing new for 10 minutes');
  });

  test('moves on by itself at six answers: to the check, replacing this page in the history (Back does not bounce)', async ({ page }) => {
    await open(page, '/setup/connect', 'connected', { frozen: false });
    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page).toHaveURL(/\/setup\/questions$/);
    await setState({ setup: 'asking3' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { name: '3 of 6 answered' })).toBeVisible();
    await setState({ setup: 'ready' });
    await page.clock.fastForward(3_100);
    await expect(page).toHaveURL(/\/setup\/check$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Here's what I understood");
    await page.goBack();
    await expect(page).toHaveURL(/\/setup\/connect$/);
  });

  test('opened with six answers already, it goes straight to the check', async ({ page }) => {
    await setState({ setup: 'ready' });
    const res = (await page.goto('/setup/questions'))!;
    await expect(page).toHaveURL(/\/setup\/check$/);
    expect(res.url()).toMatch(/\/setup\/check$/);
  });
});

test.describe('step 3, check', () => {
  test('the spec\'s words, six rows in the person\'s words, and Fix on each; what is always on under Never; nothing saved from here', async ({ page }) => {
    await open(page, '/setup/check', 'ready');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Here's what I understood");
    await expect(main(page)).toContainText("Read it through. Fix anything that's off, then save. Nothing is saved yet.");
    const rows = page.getByRole('list').filter({ hasText: 'Name and voice' }).getByRole('listitem');
    await expect(rows).toHaveCount(6);
    for (const [i, label, answer] of [
      [0, 'Name and voice', 'Moth. Short and friendly, no long hellos.'],
      [1, 'Your work', 'You run Dispatch for Quillon Works and report to Odette Marsh. Your team is Lucinda, Dov and Idris.'],
      [2, 'Off your plate', 'Sorting the returns mailbox and the weekly figures.'],
      [3, 'Never', 'Promise a customer a delivery date.'],
      [4, 'Hours and brief', '8:00 AM to 4:30 PM. Brief on workdays at 6:37 AM, your local time.'],
      [5, 'Working on now', 'Holiday phone cover, the returns clean-up, and the Larkin Road order.'],
    ] as const) {
      await expect(rows.nth(i)).toContainText(label);
      await expect(rows.nth(i)).toContainText(answer);
      await expect(rows.nth(i).getByRole('button', { name: new RegExp(`^Fix ${label}$`) })).toBeVisible();
    }
    await expect(rows.nth(3)).toContainText("Always on: never send anything as you that you haven't seen, never touch passwords or sign-ins, never delete what can't be brought back.");
    await expect(main(page).getByText('Always on:')).toHaveCount(1);
    await expect(main(page)).not.toContainText('One answer is missing');
    // the spec's [Done], [Undo my fix] and [Answer again in Claude] are not drawn: this screen cannot write
    for (const gone of ['Done', 'Undo my fix', 'Answer again in Claude']) await expect(main(page)).not.toContainText(gone);
    await expect(page.getByRole('textbox')).toHaveCount(0);
  });

  test('Fix copies "Change my Nyx answer about [row name]." and says Copied; Yes, save this copies "Save my Nyx answers as they are."; the helper is under them', async ({ page }) => {
    await open(page, '/setup/check', 'ready');
    const rows = page.getByRole('list').filter({ hasText: 'Name and voice' }).getByRole('listitem');
    await rows.nth(1).getByRole('button', { name: 'Fix Your work' }).click();
    expect(await copiedTexts(page)).toEqual(['Change my Nyx answer about Your work.']);
    await expect(rows.nth(1).getByRole('button')).toHaveText('Copied');
    await expect(status(page)).toHaveText('Copied');
    await rows.nth(4).getByRole('button', { name: 'Fix Hours and brief' }).click();
    expect((await copiedTexts(page)).at(-1)).toBe('Change my Nyx answer about Hours and brief.');
    const save = page.getByRole('button', { name: 'Yes, save this' });
    await expect(save).toBeEnabled();
    await save.click();
    expect((await copiedTexts(page)).at(-1)).toBe('Save my Nyx answers as they are.');
    await expect(main(page)).toContainText('Copies the request. Paste it to Claude Code.');
    expect(await copyAsked(page)).not.toContain(false);
    await page.clock.fastForward(3_100);
    await expect(save).toHaveText('Yes, save this');
  });

  test('a copy that fails shows the request, selected, and never says Copied', async ({ page }) => {
    await open(page, '/setup/check', 'ready', { clipboard: 'throw' });
    await page.getByRole('button', { name: 'Yes, save this' }).click();
    await expect(main(page).getByText('Save my Nyx answers as they are.', { exact: true })).toBeVisible();
    expect(await selectedText(page)).toBe('Save my Nyx answers as they are.');
    await expect(main(page).getByText('Copied', { exact: true })).toHaveCount(0);
  });

  test('"One answer is missing": a brick note, Add in place of Fix on Never, and Yes, save this is off', async ({ page }) => {
    await open(page, '/setup/check', 'missing');
    const note = main(page).locator('.note');
    await expect(note).toContainText('One answer is missing');
    await expect(note).toContainText('Say at least one thing your Claude must never do. Then you can save.');
    await expect(note).toHaveClass(/note-brick/);
    const rows = page.getByRole('list').filter({ hasText: 'Name and voice' }).getByRole('listitem');
    await expect(rows.nth(3)).toContainText("You haven't said yet.");
    await expect(rows.nth(3).getByRole('button', { name: 'Add Never' })).toBeVisible();
    await expect(rows.nth(3).getByRole('button', { name: /^Fix/ })).toHaveCount(0);
    await expect(rows.nth(3)).toContainText('Always on:');
    await expect(page.getByRole('button', { name: 'Yes, save this' })).toBeDisabled();
    await rows.nth(3).getByRole('button', { name: 'Add Never' }).click();
    expect(await copiedTexts(page)).toEqual(['Change my Nyx answer about Never.']);
    await page.clock.resume(); // (axe waits on timers)
    expect(await axe(page)).toEqual([]);
    await page.clock.pauseAt(new Date('2026-12-08T09:30:00+09:00')); // (the jump can fire an ask: let it be answered before the state changes, or its answer would schedule the next ask on a clock that is stopped)
    await page.waitForLoadState('networkidle');
    // the answer comes in: the note goes, the row is the person's words, the button is on
    await setState({ setup: 'ready' });
    await expect(async () => {
      await page.clock.fastForward(3_100);
      await expect(main(page)).not.toContainText('One answer is missing', { timeout: 500 });
    }).toPass();
    await expect(rows.nth(3)).toContainText('Promise a customer a delivery date.');
    await expect(page.getByRole('button', { name: 'Yes, save this' })).toBeEnabled();
  });

  test('Fix is a 44 by 44 target, however short its word', async ({ page }) => {
    await open(page, '/setup/check', 'ready');
    for (const b of await main(page).getByRole('button', { name: /^Fix / }).all()) {
      const box = (await b.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
  });

  test('a long answer is cut and the screen says so; a whole one says nothing', async ({ page }) => {
    await open(page, '/setup/check', 'hostile');
    await expect(main(page)).toContainText('More than this is not shown here.');
    await open(page, '/setup/check', 'ready');
    await expect(main(page)).not.toContainText('not shown here');
  });

  test('with an answer missing, Yes, save this is off, and the screen says why (fewer than six answered never gets here: it is sent back to the questions)', async ({ page }) => {
    await open(page, '/setup/check', 'missing');
    await expect(page.getByRole('button', { name: 'Yes, save this' })).toBeDisabled();
    await expect(main(page)).toContainText('One answer is missing');
  });

  test('the person\'s words are only text: no markup, no link, no script; line breaks kept; a very long answer is cut, not a sideways scroll', async ({ page }) => {
    await open(page, '/setup/check', 'hostile');
    await expect(main(page)).toContainText('<script>window.__pwned=1</script> **bold** [click](javascript:window.__pwned=1) {@html "<b>x</b>"}');
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    await expect(main(page).locator('script, img, b, strong, a[href^="javascript"]')).toHaveCount(0);
    await expect(main(page).locator('li a')).toHaveCount(0);
    const second = page.getByRole('list').filter({ hasText: 'Name and voice' }).getByRole('listitem').nth(1);
    expect(await second.locator('.answer').innerText()).toMatch(/^Line one\nLine two\n\nAfter a gap w+/);
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `at ${width}`).toBeLessThanOrEqual(0);
    }
  });

  test('moves on by itself when set-up is done: to the Saved screen, not straight to Mine', async ({ page }) => {
    await open(page, '/setup/check', 'ready', { frozen: false });
    await setState({ setup: 'done' });
    await page.clock.fastForward(3_100);
    await expect(page).toHaveURL(/\/setup\/done$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Saved');
  });

  test('opened when set-up is already done, it goes to the Saved screen', async ({ page }) => {
    await setState({ setup: 'done' });
    await page.goto('/setup/check');
    await expect(page).toHaveURL(/\/setup\/done$/);
  });

  test('opened before the core is that far on, it goes to the step the core says, not to rows of "You haven\'t said yet." and a save that is off', async ({ page }) => {
    for (const [setup, to] of [['asking3', '/setup/questions'], ['asking1', '/setup/questions'], ['connected', '/setup/questions'], ['notconnected', '/setup/connect']] as const) {
      await setState({ setup });
      await page.goto('/setup/check');
      expect(new URL(page.url()).pathname, setup).toBe(to);
      await expect(page.getByText("You haven't said yet."), setup).toHaveCount(0);
    }
    // six answered, one of them empty: that is the missing screen, and it stays
    await setState({ setup: 'missing' });
    await page.goto('/setup/check');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Here's what I understood");
    await expect(main(page)).toContainText('One answer is missing');
  });

  test('Questions opened before Claude is connected goes to Connect', async ({ page }) => {
    await setState({ setup: 'notconnected' });
    await page.goto('/setup/questions');
    expect(new URL(page.url()).pathname).toBe('/setup/connect');
  });
});

test.describe('step 4, saved', () => {
  test('the spec\'s words: Saved, the first three pages with Read and fix, the brief, Go to Mine and Change an answer; every step reached and none current', async ({ page }) => {
    await open(page, '/setup/done', 'done');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Saved');
    await expect(page).toHaveTitle('Saved · Nyx');
    await expect(main(page)).toContainText('Your answers are in Mine. Only you and your Claude can see them.');
    const pages = page.getByRole('region', { name: 'Your first three pages' });
    await expect(pages.getByRole('heading', { level: 3 })).toHaveText(['How to work with me', 'My work', 'My open items']);
    expect(plain(await pages.locator('header .meta').innerText())).toBe('Made from your answers, December 8 at 9:20 AM');
    const links = pages.getByRole('link', { name: /^Read and fix/ });
    await expect(links).toHaveCount(3);
    await expect(links.nth(0)).toHaveAccessibleName('Read and fix How to work with me');
    expect(await links.evaluateAll((l) => l.map((a) => a.getAttribute('href')))).toEqual(['/page/00000000-0000-4000-8000-000000000031', '/page/00000000-0000-4000-8000-000000000032', '/page/00000000-0000-4000-8000-000000000033']);
    const brief = page.getByRole('region', { name: 'Your brief' });
    expect(plain(await brief.innerText())).toContain('Workdays at 6:37 AM, your local time, starting tomorrow. Your first one is being made now and takes about three minutes.');
    await expect(page.getByRole('link', { name: 'Go to Mine' })).toHaveAttribute('href', '/');
    await expect(page.getByRole('button', { name: 'Change an answer' })).toBeEnabled();
    // Change the time has nowhere to go until Settings has a Morning brief section: not drawn
    await expect(main(page)).not.toContainText('Change the time');
    // the steps: all three reached, none current, the reached ones said to a screen reader
    const steps = page.getByRole('list', { name: 'Set-up steps' });
    await expect(steps.locator('[aria-current="step"]')).toHaveCount(0);
    await expect(steps.locator('li.reached')).toHaveCount(3);
    expect(plain(await steps.innerText()).replace(/\s+/g, ' ').replace(/ ,/g, ',')).toBe('1. Connect, done 2. Questions, done 3. Check, done');
    await expect(page.getByRole('navigation')).toHaveCount(0);
  });

  test('once the first brief has arrived it no longer says it is being made; saved with no pages (or no time it was done) is never a Saved screen of nothing', async ({ page }) => {
    await open(page, '/setup/done', 'donearrived');
    expect(plain(await page.getByRole('region', { name: 'Your brief' }).innerText())).toContain('Workdays at 6:37 AM, your local time, starting tomorrow.');
    await expect(main(page)).not.toContainText('being made now');
    await setState({ setup: 'donebare' });
    await page.goto('/setup/done');
    await expect(page).toHaveURL(/\/setup\/not-ready$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Set-up isn't ready yet");
    await expect(page.getByRole('heading', { name: 'Saved' })).toHaveCount(0);
  });

  test('Change an answer copies a line for Claude and says Copied; Go to Mine goes to Mine', async ({ page }) => {
    await open(page, '/setup/done', 'done', { frozen: false });
    await page.getByRole('button', { name: 'Change an answer' }).click();
    expect(await copiedTexts(page)).toEqual(['Change one of my Nyx answers.']);
    await expect(status(page)).toHaveText('Copied');
    await page.getByRole('link', { name: 'Go to Mine' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  });

  test('a page title is only text, and a page id that is not an id is no link', async ({ page }) => {
    await open(page, '/setup/done', 'donehostile', { frozen: false });
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
    await expect(page.getByRole('heading', { level: 3 }).first()).toHaveText('<img src=x onerror="window.__pwned=1"> **bold**');
    await expect(page.getByRole('link', { name: /^Read and fix/ })).toHaveCount(2);
    for (const a of await main(page).locator('a[href]').all()) expect(await a.getAttribute('href')).toMatch(/^\/($|page\/[0-9a-f-]{36}$)/);
  });

  test('opened before it is saved, it goes to the step the core says', async ({ page }) => {
    for (const [setup, to] of [['ready', '/setup/check'], ['missing', '/setup/check'], ['asking3', '/setup/questions'], ['notconnected', '/setup/connect']] as const) {
      await setState({ setup });
      await page.goto('/setup/done');
      expect(new URL(page.url()).pathname, setup).toBe(to);
      await expect(page.getByRole('heading', { name: 'Saved' }), setup).toHaveCount(0);
    }
  });

  test('/setup/done with no cookie is sent to /sign-in, and the core is not asked', async ({ browser }) => {
    await setState();
    const ctx = await browser.newContext({ baseURL: PUBLIC });
    const r = await ctx.request.get('/setup/done', { maxRedirects: 0 });
    expect(r.status()).toBe(303);
    expect(r.headers().location).toBe('/sign-in?return_to=%2Fsetup%2Fdone');
    expect(await coreLog()).toEqual([]);
    await ctx.close();
  });
});

test.describe('the set-up screens, together', () => {
  test('the poll\'s own words ("Nyx can\'t be reached") do not follow the person to the next set-up page', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3', { frozen: false });
    await setState({ setup: 'unreachable' });
    await page.clock.fastForward(3_100);
    await expect(status(page)).toHaveText("Nyx can't be reached right now. Try again in a minute.");
    await setState({ setup: 'ready' });
    await tapTo(page, '/setup/check');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Here's what I understood");
    await expect(status(page)).toHaveText('');
  });

  test('a core that keeps failing is asked less and less often: 3, 6, 12 seconds', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    await setState({ setup: 'failed' });
    const asks = async () => (await coreLog()).filter((l) => l === 'GET /api/setup-status').length;
    await page.clock.fastForward(3_100);
    await expect.poll(asks).toBe(1);
    await page.clock.fastForward(3_100); // the second ask after the first failure: 3 s
    await expect.poll(asks).toBe(2);
    await page.clock.fastForward(3_100); // now it waits 6 s
    expect(await asks()).toBe(2);
    await page.clock.fastForward(3_100);
    await expect.poll(asks).toBe(3);
  });

  test('Welcome\'s set-up link goes to /setup, where the core picks the step', async ({ page }) => {
    await setState({ mine: 'new' });
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Set up Nyx' })).toHaveAttribute('href', '/setup');
  });
});

test('/setup goes to the step the core says: connect, then questions, then check, then Mine', async ({ page }) => {
  for (const [setup, to] of [['notconnected', '/setup/connect'], ['connected', '/setup/questions'], ['asking3', '/setup/questions'], ['paused3', '/setup/questions'], ['missing', '/setup/check'], ['ready', '/setup/check'], ['done', '/']] as const) {
    await setState({ setup });
    const res = (await page.goto('/setup'))!;
    expect(new URL(page.url()).pathname, setup).toBe(to);
    expect(res.status(), setup).toBe(200);
  }
  await setState({ setup: 'signedout' });
  await page.goto('/setup');
  await expect(page).toHaveURL(`${PUBLIC}/sign-in?return_to=%2Fsetup`);
  await setState({ setup: 'unreachable' });
  expect((await page.goto('/setup'))!.status()).toBe(503);
});

test.describe('polling', () => {
  test('asks about every 3 seconds through this server, once the page is open, and not before 3 seconds', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    expect(await setupAsks(), 'the page load').toBe(1);
    await page.clock.fastForward(2_900);
    expect(await setupAsks()).toBe(1);
    await page.clock.fastForward(200);
    await expect.poll(setupAsks).toBe(2);
    await page.clock.fastForward(2_900);
    expect(await setupAsks()).toBe(2);
    await page.clock.fastForward(200);
    await expect.poll(setupAsks).toBe(3);
  });

  test('is through our own server only: the browser meets this site and nothing else, the core is only ever read, and no cookie of the browser goes to it', async ({ page, baseURL }) => {
    const hosts = new Set<string>();
    const urls: string[] = [];
    page.on('request', (r) => {
      hosts.add(new URL(r.url()).origin);
      urls.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });
    await open(page, '/setup/questions', 'asking3');
    await page.clock.fastForward(3_100);
    await expect.poll(setupAsks).toBe(2);
    expect([...hosts]).toEqual([baseURL]);
    expect(urls).toContain('GET /setup/status');
    expect(urls.filter((u) => !u.startsWith('GET '))).toEqual([]);
    const log = await coreLog();
    expect(log.every((l) => l.startsWith('GET '))).toBe(true);
    expect(new Set(log)).toEqual(new Set(['GET /api/me', 'GET /api/setup-status']));
  });

  test('does not ask while the tab is hidden, and asks at once when it is shown again', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    await tabIs(page, 'hidden');
    await page.clock.fastForward(10_000);
    expect(await setupAsks()).toBe(1);
    await setState({ setup: 'asking1' });
    await tabIs(page, 'visible');
    await expect(page.getByRole('heading', { name: '1 of 6 answered' })).toBeVisible();
    expect(await setupAsks()).toBe(1); // (the state was set again, so the count began again: one ask, at once)
  });

  test('stops on signed out: the page is replaced by /sign-in alone (a full load, with where the person was), and the core is not asked again', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    await setState({ setup: 'signedout' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?return_to=%2Fsetup%2Fquestions`);
    await expect(page.getByText('What to call your Claude')).toHaveCount(0);
    await expect(page.getByText('Tamsin')).toHaveCount(0);
    const asks = await setupAsks();
    await page.clock.fastForward(30_000);
    expect(await setupAsks()).toBe(asks);
  });

  test('no access (403) is signed out too', async ({ page }) => {
    await open(page, '/setup/check', 'ready');
    await setState({ setup: 'forbidden' });
    await page.clock.fastForward(3_100);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
    await expect(page).toHaveURL(`${PUBLIC}/sign-in?return_to=%2Fsetup%2Fcheck`);
  });

  test('a core that cannot be reached, or fails, is said in our words while the screen stays as it was, and the saying goes when it comes back', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    await setState({ setup: 'unreachable' });
    await page.clock.fastForward(3_100);
    await expect(status(page)).toHaveText("Nyx can't be reached right now. Try again in a minute.");
    await expect(main(page).locator('.problem')).toHaveText("Nyx can't be reached right now. Try again in a minute.");
    await expect(page.getByRole('heading', { name: '3 of 6 answered' })).toBeVisible();
    await setState({ setup: 'failed' });
    await page.clock.fastForward(3_100);
    await expect(main(page).locator('.problem')).toHaveText('Something went wrong');
    await expect(main(page)).not.toContainText('secret');
    await setState({ setup: 'asking1' });
    await page.clock.fastForward(6_100); // (it backs off while the core keeps failing: 3, 6, 12 seconds)
    await expect(page.getByRole('heading', { name: '1 of 6 answered' })).toBeVisible();
    await expect(main(page).locator('.problem')).toHaveCount(0);
  });
});

test.describe('what goes wrong', () => {
  test('a wrong shape ends as "Something went wrong" (500), never a half page, never the core\'s words', async ({ page }) => {
    for (const setup of ['badstate', 'badfive', 'badnewline', 'badlong', 'badbidi', 'badnull']) {
      await setState({ setup });
      const res = (await page.goto('/setup/connect'))!;
      expect(res.status(), setup).toBe(500);
      await expect(page.getByRole('main'), setup).toHaveText('Something went wrong');
      await expect(page.locator('pre'), setup).toHaveCount(0);
    }
  });

  test('the core down or failing, on each screen, says only our words and the right status; signed out or access off is sent to /sign-in', async ({ page }) => {
    for (const path of ['/setup/connect', '/setup/questions', '/setup/check']) {
      for (const [setup, code, words] of [['unreachable', 503, "Nyx can't be reached right now. Try again in a minute."], ['failed', 500, 'Something went wrong']] as const) {
        await setState({ setup });
        const res = (await page.goto(path))!;
        expect(res.status(), `${path} ${setup}`).toBe(code);
        await expect(page.getByRole('main'), `${path} ${setup}`).toHaveText(words);
        await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
      }
      for (const setup of ['signedout', 'forbidden']) {
        await setState({ setup });
        await page.goto(path);
        await expect(page, `${path} ${setup}`).toHaveURL(`${PUBLIC}/sign-in?return_to=${encodeURIComponent(path)}`);
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
      }
    }
  });

  test('no cookie: a page is sent (303) to /sign-in with where the person was, the poll address is 401 and not a redirect, and the core is never asked', async ({ browser }) => {
    await setState();
    const ctx = await browser.newContext({ baseURL: PUBLIC });
    for (const path of ['/setup', '/setup/connect', '/setup/questions', '/setup/check']) {
      const r = await ctx.request.get(path, { maxRedirects: 0 });
      expect(r.status(), path).toBe(303);
      expect(r.headers().location, path).toBe(`/sign-in?return_to=${encodeURIComponent(path)}`);
    }
    const poll = await ctx.request.get('/setup/status', { maxRedirects: 0 });
    expect(poll.status()).toBe(401);
    expect(poll.headers().location).toBeUndefined();
    expect(await coreLog(), 'a signed-out request must never reach the core').toEqual([]);
    await ctx.close();
  });
});

test('nothing private reaches the browser: not the session, not the person\'s id, not the core\'s own words for a question, not the fields we do not draw', async ({ page }) => {
  const bodies: Promise<string>[] = [];
  page.on('response', (r) => {
    if (new URL(r.url()).origin !== PUBLIC) return;
    bodies.push(r.text().then((t) => `${r.url()}\n${t}`, () => r.url()));
  });
  await open(page, '/setup/questions', 'asking3', { frozen: false });
  await setState({ setup: 'ready' });
  await tapTo(page, '/setup/check');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText("Here's what I understood");
  const html = await page.content();
  const all = [...(await Promise.all(bodies)), html].join('\n');
  expect(all).not.toContain(GOOD_SESSION);
  expect(all).not.toContain('person-demo');
  for (const secret of ['What to call the assistant', 'last_seen', 'first_pages', 'last_activity']) expect(all, secret).not.toContain(secret);
  expect(all).toContain('Call it'.slice(0, 0) + 'Moth. Short and friendly');
});

test('the poll address answers only GET, with no store and only the fields the screens draw', async ({ page }) => {
  const request = page.request; // (the page's own: it carries the session)
  await setState({ setup: 'asking3' });
  const res = await request.get('/setup/status');
  expect(res.status()).toBe(200);
  expect(res.headers()['cache-control']).toBe('private, no-store');
  const body = (await res.json()) as { status: Record<string, unknown> };
  expect(Object.keys(body.status).sort()).toEqual(['answered', 'brief', 'connect', 'connection', 'currentQuestion', 'done', 'doneAt', 'firstPages', 'missingRequired', 'questions', 'quietMinutes', 'sources', 'state', 'total', 'truncated']);
  // (with the app's own Origin, as the hook insists on one for every write; without it the answer is 403 before the route is reached)
  const own = { origin: PUBLIC };
  expect((await request.post('/setup/status', { data: {}, headers: own })).status()).toBe(405);
  expect((await request.put('/setup/status', { data: {}, headers: own })).status()).toBe(405);
  expect([403, 405]).toContain((await request.delete('/setup/status', { headers: own })).status());
  expect((await coreLog()).every((l) => l.startsWith('GET '))).toBe(true);
});

test.describe("set-up isn't ready on this server (the core answers 404 to the set-up status)", () => {
  const WORDS = "Nyx can't run set-up on this server yet. Your pages and your team's pages work as usual.";

  test('every set-up address draws the one plain screen: the heading, the words, Go to Mine, and no steps', async ({ page }) => {
    await setState({ setup: 'notready' });
    for (const path of ['/setup', '/setup/connect', '/setup/questions', '/setup/check', '/setup/done', '/setup/not-ready']) {
      const res = (await page.goto(path))!;
      expect(res.status(), path).toBe(200);
      expect(new URL(page.url()).pathname, path).toBe('/setup/not-ready');
      await expect(page.getByRole('heading', { level: 1 }), path).toHaveText("Set-up isn't ready yet");
      await expect(page).toHaveTitle("Set-up isn't ready yet · Nyx");
      await expect(main(page), path).toContainText(WORDS);
      await expect(page.getByRole('link', { name: 'Go to Mine' }), path).toHaveAttribute('href', '/');
      await expect(page.getByRole('list', { name: 'Set-up steps' }), path).toHaveCount(0);
      await expect(page.getByRole('button'), path).toHaveCount(0);
    }
  });

  test('Go to Mine goes to Mine', async ({ page }) => {
    await setState({ setup: 'notready' });
    await page.goto('/setup/connect');
    await page.getByRole('link', { name: 'Go to Mine' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mine');
  });

  test('the poll stops at the first 404, with no backoff loop and nothing said as a problem; the page moves to the plain screen', async ({ page }) => {
    await open(page, '/setup/questions', 'asking3');
    await setState({ setup: 'notready' });
    await page.clock.fastForward(3_100);
    await expect(page).toHaveURL(/\/setup\/not-ready$/);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Set-up isn't ready yet");
    const asks = await setupAsks();
    expect(asks).toBe(1); // (the one that was answered 404; the loads of the plain screen ask nothing)
    await page.clock.fastForward(120_000);
    expect(await setupAsks()).toBe(asks);
    await expect(status(page)).toHaveText('');
  });

  test("the poll address answers 404 itself (not a redirect, not our \"went wrong\")", async ({ page }) => {
    await setState({ setup: 'notready' });
    const res = await page.request.get('/setup/status', { maxRedirects: 0 });
    expect(res.status()).toBe(404);
  });

  test("Welcome's Set up Nyx stays, and leads there: no dead link", async ({ page }) => {
    await setState({ mine: 'new', setup: 'notready' });
    await page.goto('/');
    await page.getByRole('link', { name: 'Set up Nyx' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText("Set-up isn't ready yet");
    expect(new URL(page.url()).pathname).toBe('/setup/not-ready');
  });

  test('a core that does answer is not mistaken for this: a 500 is still "Something went wrong"', async ({ page }) => {
    await setState({ setup: 'failed' });
    expect((await page.goto('/setup/connect'))!.status()).toBe(500);
  });
});
