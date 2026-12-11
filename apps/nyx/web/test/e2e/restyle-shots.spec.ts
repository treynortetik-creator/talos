// Pictures of Home (Mine), a page and Search, in each theme, at 1280 and 390, for looking at by eye (no assertions on pixels).
// SHOTS_DIR: where they go (default test-results/restyle-shots). SHOTS_THEMES: comma list, default "dark,light" (a build with no theme choice only has "light").
import { mkdirSync } from 'node:fs';
import { PAGE, setState, test } from './helpers.ts';

const DIR = process.env.SHOTS_DIR ?? 'test-results/restyle-shots';
const THEMES = (process.env.SHOTS_THEMES ?? 'dark,light').split(',');
mkdirSync(DIR, { recursive: true });
test.beforeEach(({}, info) => test.skip(info.project.name !== 'desktop', 'one project takes the pictures'));

const SCREENS = [
  { name: 'home', path: '/' },
  { name: 'page', path: PAGE(1) },
  { name: 'search', path: '/search?q=returning+shelving' },
  { name: 'explore', path: '/explore' },
  { name: 'graph', path: '/explore/graph' },
];

for (const s of SCREENS)
  for (const theme of THEMES)
    for (const [width, height] of [[1280, 900], [390, 844]] as const)
      test(`shot ${s.name}-${theme}-${width}`, async ({ page }) => {
        await setState({});
        await page.addInitScript((t) => { try { localStorage.setItem('nyx-theme', t); } catch { /* none */ } }, theme);
        await page.setViewportSize({ width, height });
        await page.goto(s.path);
        await page.getByRole('main').waitFor();
        await page.waitForLoadState('networkidle');
        // the graph is looked at once it is drawn (where this browser can draw it), with a page chosen so the panel is in the picture
        if (s.name === 'graph' && (await page.locator('#graph[data-state="loading"], #graph[data-state="drawn"]').count())) {
          await page.locator('#graph[data-state="drawn"]').waitFor({ timeout: 45_000 });
          await page.locator('#graph').focus();
          await page.keyboard.press('ArrowRight');
          await page.getByRole('region', { name: 'Chosen page' }).waitFor();
        }
        await page.screenshot({ path: `${DIR}/${s.name}-${theme}-${width}.png`, fullPage: true });
      });
