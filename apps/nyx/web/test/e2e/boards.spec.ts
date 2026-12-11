// Screenshots of each board state at 1280 and 390, named like the board, using the mock core’s synthetic data.
import { mkdirSync } from 'node:fs';
import { type Page } from '@playwright/test';
import { PAGE, expect, fakeClipboard, frozenClock, setState, test } from './helpers.ts';

test.beforeEach(({}, info) => test.skip(info.project.name !== 'desktop', 'one project takes the pictures'));
mkdirSync('test-results/boards', { recursive: true });

type Board = { name: string; phone: string; state: { mine?: string; shell?: string; setup?: string; briefs?: string }; path: string; before?: (page: Page) => Promise<void> };
/** The first screen after a copy and 2 minutes with no connection (the clock stands still until then). */
const failedConnect = async (page: Page): Promise<void> => {
  await page.getByRole('button', { name: 'Copy the terminal lines' }).click();
  await page.clock.fastForward(121_000);
  await expect(page.getByRole('main').getByText("That didn't connect")).toBeVisible();
};

const BOARDS: Board[] = [
  { name: 'Main', phone: 'MinePhone', state: {}, path: '/' },
  { name: 'MineNew', phone: 'MineNewPhone', state: { mine: 'new', shell: 'zero' }, path: '/' },
  { name: 'MineLate', phone: 'MineLatePhone', state: { mine: 'notarrived' }, path: '/' },
  { name: 'PageMine', phone: 'PageMinePhone', state: {}, path: PAGE(1) },
  { name: 'PageMineSaved', phone: 'PageMineSavedPhone', state: {}, path: `${PAGE(1)}?saved=1` },
  { name: 'PageTeam', phone: 'PageTeamPhone', state: {}, path: PAGE(2) },
  // The set-up boards (SetupFix is not built: there is no write call, so Fix is a line to copy)
  { name: 'SetupConnect', phone: 'SetupConnectPhone', state: { setup: 'notconnected' }, path: '/setup/connect' },
  { name: 'SetupFailed', phone: 'SetupFailedPhone', state: { setup: 'notconnected' }, path: '/setup/connect', before: failedConnect },
  { name: 'SetupConnected', phone: 'SetupConnectedPhone', state: { setup: 'connected' }, path: '/setup/connect' },
  { name: 'SetupQuestions', phone: 'SetupQuestionsPhone', state: { setup: 'connected' }, path: '/setup/questions' },
  { name: 'SetupProgress', phone: 'SetupProgressPhone', state: { setup: 'asking3' }, path: '/setup/questions' },
  { name: 'SetupPaused', phone: 'SetupPausedPhone', state: { setup: 'paused3' }, path: '/setup/questions' },
  { name: 'SetupReadback', phone: 'SetupReadbackPhone', state: { setup: 'ready' }, path: '/setup/check' },
  { name: 'SetupMissing', phone: 'SetupMissingPhone', state: { setup: 'missing' }, path: '/setup/check' },
  { name: 'SetupPages', phone: 'SetupPagesPhone', state: { setup: 'done' }, path: '/setup/done' },
  // The brief (the home card states have boards Main and MineLate; the empty state and an earlier brief have none: these are ours)
  { name: 'MineBriefPartial', phone: 'MineBriefPartialPhone', state: { mine: 'partial' }, path: '/' },
  { name: 'MineBriefNone', phone: 'MineBriefNonePhone', state: { mine: 'none' }, path: '/' },
  { name: 'BriefEarlier', phone: 'BriefEarlierPhone', state: {}, path: '/brief/2026-12-07' },
];

for (const b of BOARDS)
  for (const [width, height, file] of [[1280, 900, b.name], [390, 844, b.phone]] as const)
    test(`picture ${file}-${width}`, async ({ page }) => {
      await setState(b.state);
      await fakeClipboard(page);
      await frozenClock(page);
      await page.setViewportSize({ width, height });
      await page.goto(b.path);
      await page.getByRole('main').waitFor();
      await page.waitForLoadState('networkidle');
      await b.before?.(page);
      await page.screenshot({ path: `test-results/boards/${file}-${width}.png`, fullPage: true });
    });
