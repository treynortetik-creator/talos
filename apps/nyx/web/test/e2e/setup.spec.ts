import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { PUBLIC } from '../../playwright.config.ts';
import { GOOD_SESSION } from '../mock/constants.ts';
import { copiedTexts, copyAsked, coreLog, expect, fakeClipboard, frozenClock, noSideways, plain, selectedText, setState, tapTo, test } from './helpers.ts';

test.beforeEach(() => setState());

const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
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

