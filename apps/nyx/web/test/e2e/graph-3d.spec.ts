import AxeBuilder from '@axe-core/playwright';
import { type Browser, type Page } from '@playwright/test';
import { PAGE, expect, noSideways, setState, test } from './helpers.ts';

// The drawing of the graph. Whether this machine's headless browser has WebGL is asked first: with it, the drawing is checked (and again with WebGL forced where the browser lets
// the test do that); without it, the tests that need a drawing are skipped WITH THEIR REASON, and the test that says what a browser without WebGL sees runs instead of them,
// so a machine with no WebGL never passes by checking nothing.
const main = (page: Page) => page.getByRole('main');
const axe = async (page: Page) => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
const graph = (page: Page) => page.locator('#graph');
const live = (page: Page) => page.locator('[aria-live="polite"]');
const panel = (page: Page) => page.getByRole('region', { name: 'Chosen page' });
const BUNDLE = /\/graph\/graph\.js/;
type Hooks = { camera(): number; position(): number[]; pointers(): number[]; fitted(): boolean; fitMs(): number; autoRotate(): boolean; damping(): boolean; ground(): string; particles(i: number): number; labels(): number; nodeScreen(i: number): { x: number; y: number } | null };
/** Reads one of the test hooks the e2e build keeps in the graph bundle. (An expression, so the page's own policy, which allows no eval, is not asked.) */
const hook = <T, A = undefined>(page: Page, f: (h: Hooks, a: A) => T, arg?: A): Promise<T> => page.evaluate(`(${f.toString()})(window.__exploreGraph, ${JSON.stringify(arg ?? null)})`) as Promise<T>;
const canDraw = (page: Page): Promise<boolean> => page.evaluate(() => { const c = document.createElement('canvas'); return !!(c.getContext('webgl2') ?? c.getContext('webgl')); });
const bundleRequests = (page: Page): string[] => { const seen: string[] = []; page.on('request', (r) => BUNDLE.test(r.url()) && seen.push(r.url())); return seen; };
const errors = (page: Page): string[] => { const e: string[] = []; page.on('console', (m) => m.type() === 'error' && e.push(m.text())); page.on('pageerror', (x) => e.push(x.message)); return e; };
/** The layout runs one step a frame, 200 steps, then the graph is framed: a few seconds in a headless browser with software GL, and the state says when it is done. */
const DRAWN = { timeout: 45_000 };
const NO_WEBGL = 'no WebGL in this headless browser here: the "no WebGL" tests are what ran';

test.beforeEach(() => setState({ shell: 'atlas' }));

test('the graph is drawn where the browser can, and where it cannot the list is all there is and nothing is fetched', async ({ page }) => {
  const seen = bundleRequests(page);
  const errs = errors(page);
  const api: string[] = [];
  page.on('request', (r) => new URL(r.url()).pathname.startsWith('/api') && api.push(r.url()));
  await page.goto('/explore/graph');
  const webgl = await canDraw(page);
  test.info().annotations.push({ type: 'webgl', description: webgl ? 'available: the drawing was checked' : 'unavailable: the no-WebGL fallback was checked' });
  if (webgl) {
    await expect(graph(page)).toHaveAttribute('data-state', 'drawn', DRAWN);
    await expect(graph(page)).toHaveAttribute('data-pages', '15');
    await expect(graph(page).locator('canvas')).toHaveCount(1);
    expect(seen).toHaveLength(1);
    await expect(live(page)).toHaveText('15 pages and 13 links. 5 in Mine, 7 in My team, 3 in Company.');
    await expect(page.getByRole('group', { name: /^Your pages as a 3D graph\./ })).toBeVisible();
    // the list is still there, folded away
    await expect(page.locator('details.listwrap')).not.toHaveAttribute('open', '');
  } else {
    await expect(graph(page)).toHaveAttribute('data-state', 'nowebgl');
    await expect(main(page).getByText("This browser can't draw the graph. The list has the same pages and links.")).toBeVisible();
    expect(seen).toEqual([]);
    await expect(graph(page).locator('canvas')).toHaveCount(0);
    await expect(page.locator('details.listwrap')).toHaveAttribute('open', '');
    await expect(page.getByRole('region', { name: 'Pages as a list' }).locator('a.page-link')).toHaveCount(15);
  }
  expect(errs).toEqual([]);
  expect(api).toEqual([]);
});

test('a browser with no WebGL: the notice, the whole list with working links, no canvas, and the 3D code is never asked for', async ({ page }) => {
  await page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return /webgl/.test(kind) ? null : (real as (...a: unknown[]) => unknown).call(this, kind, ...rest);
    } as typeof real;
  });
  const seen = bundleRequests(page);
  const errs = errors(page);
  await page.goto('/explore/graph');
  await expect(graph(page)).toHaveAttribute('data-state', 'nowebgl');
  await expect(main(page).getByText("This browser can't draw the graph. The list has the same pages and links.")).toBeVisible();
  await expect(page.locator('details.listwrap')).toHaveAttribute('open', '');
  await expect(page.locator('.stagewrap')).toBeHidden();
  await expect(graph(page).locator('canvas')).toHaveCount(0);
  // the legend stays a plain list: nothing to press when nothing is drawn
  await expect(main(page).getByRole('button', { name: /^Mine/ })).toHaveCount(0);
  const list = page.getByRole('region', { name: 'Pages as a list' });
  await expect(list.locator('a.page-link')).toHaveCount(15);
  await list.getByRole('link', { name: 'Refund limits' }).click();
  await expect(page).toHaveURL(new RegExp(`${PAGE(41)}$`));
  expect(seen).toEqual([]);
  expect(errs).toEqual([]);
  expect(await axe(page)).toEqual([]);
});

test('a bundle that fails to load: "Couldn\'t draw the graph" with a way to ask again, and the list stays', async ({ page }) => {
  // (a browser that can draw: the probe is told yes, so the only thing that fails is the file)
  await page.addInitScript(() => {
    const real = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
      return /webgl/.test(kind) ? ({ getExtension: () => null } as unknown as RenderingContext) : (real as (...a: unknown[]) => unknown).call(this, kind, ...rest);
    } as typeof real;
  });
  await page.route(BUNDLE, (r) => r.abort());
  await page.goto('/explore/graph');
  await expect(graph(page)).toHaveAttribute('data-state', 'failed');
  await expect(main(page).getByText("Couldn't draw the graph. Try again.")).toBeVisible();
  await expect(main(page).getByRole('link', { name: 'Try again' })).toHaveAttribute('href', '/explore/graph');
  await expect(page.locator('details.listwrap')).toHaveAttribute('open', '');
  expect(await axe(page)).toEqual([]);
});

test('the 3D code is never asked for on any other screen', async ({ page }) => {
  const seen = bundleRequests(page);
  for (const path of ['/', '/team', '/company', '/search?q=refund', '/explore', '/explore?place=team&section=Phones', '/settings', PAGE(1), `${PAGE(1)}/edit`, '/reviews']) {
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    // nor does any page name it as something to preload
    expect(await page.locator('link[rel="modulepreload"], link[rel="preload"]').evaluateAll((l) => l.map((x) => (x as HTMLLinkElement).href).filter((h) => /graph\.js/.test(h))), path).toEqual([]);
  }
  expect(seen).toEqual([]);
});

function drawTests(t: typeof test, forced: boolean): void {
  const open = async (page: Page, path = '/explore/graph'): Promise<void> => {
    await page.goto(path);
    test.skip(!(await canDraw(page)), NO_WEBGL);
    await expect(graph(page)).toHaveAttribute('data-state', 'drawn', DRAWN);
  };
  /** Where a page is on the screen: the graph has settled and been framed, so this is where a person would tap. */
  const at = async (page: Page, i: number): Promise<{ x: number; y: number }> => {
    await expect.poll(() => hook(page, (h) => h.fitted())).toBe(true);
    // (on a phone the drawing is below the fold: a person scrolls to it, and so does the test, before it reads where a page is)
    await graph(page).scrollIntoViewIfNeeded();
    const p = await hook(page, (h, n: number) => h.nodeScreen(n), i);
    expect(p).not.toBeNull();
    return p!;
  };
  const tapAt = async (page: Page, p: { x: number; y: number }): Promise<void> => {
    // a phone taps with no move before it, a computer clicks with no wait for a hover: both go to the position and press at once
    if (test.info().project.use.hasTouch) await page.touchscreen.tap(p.x, p.y);
    else await page.mouse.click(p.x, p.y);
  };
  const tag = forced ? ' (WebGL forced)' : '';

  t(`a click or a tap on a page chooses the page under it, with no hover first${tag}`, async ({ page }) => {
    await open(page);
    const p = await at(page, 0);
    await tapAt(page, p);
    await expect(panel(page)).toBeVisible();
    await expect(panel(page)).toContainText('Refund policy');
    await expect(live(page)).toHaveText('Refund policy, a page in Company. Links to 1 page. Linked from 4 pages.');
    expect(await hook(page, (h) => h.pointers())).toEqual([]);
    // a tap on empty space chooses none
    const box = (await graph(page).boundingBox())!;
    await tapAt(page, { x: box.x + 4, y: box.y + 4 });
    await expect(panel(page)).toHaveCount(0);
    await expect(live(page)).toHaveText('No page chosen.');
  });

  t(`the panel shows what the page links to, and Open page goes to its own screen${tag}`, async ({ page }) => {
    await open(page);
    await tapAt(page, await at(page, 0));
    await expect(panel(page).getByRole('link', { name: 'Open page' })).toHaveAttribute('href', PAGE(49));
    await expect(panel(page).getByText('Linked from')).toBeVisible();
    await panel(page).getByRole('button', { name: 'Refund limits' }).click();
    await expect(panel(page)).toContainText('Refund limits');
    await panel(page).getByRole('button', { name: 'Back' }).click();
    await expect(panel(page)).toContainText('Refund policy');
    await panel(page).getByRole('button', { name: 'Close' }).click();
    await expect(panel(page)).toHaveCount(0);
  });

  t(`the keyboard: arrows move between linked pages, Enter opens the page, Escape closes${tag}`, async ({ page }) => {
    await open(page);
    await graph(page).focus();
    await page.keyboard.press('ArrowRight');
    await expect(panel(page)).toContainText('Refund policy');
    await page.keyboard.press('ArrowRight');
    await expect(panel(page).locator('p.name')).not.toHaveText('Refund policy');
    await expect(live(page)).toContainText(', a page in ');
    await page.keyboard.press('ArrowLeft');
    await expect(panel(page)).toContainText('Refund policy');
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${PAGE(49)}$`));
  });

  t(`a page chosen in the list is chosen in the drawing, and the page does not move${tag}`, async ({ page }) => {
    await open(page);
    await page.locator('details.listwrap > summary').click();
    await page.getByRole('region', { name: 'Pages as a list' }).getByRole('link', { name: 'Weekend cover', exact: true }).click();
    await expect(page).toHaveURL(/\/explore\/graph$/);
    await expect(panel(page)).toContainText('Weekend cover');
    await expect(graph(page)).toBeFocused();
  });

  t(`the find box narrows the drawing to the matches and the pages they link to, and says so${tag}`, async ({ page }) => {
    await open(page);
    await page.getByLabel('Find a page').fill('weekend');
    await expect(graph(page)).toHaveAttribute('data-shown', '3');
    await expect(live(page)).toHaveText('1 page match.');
    await page.getByLabel('Find a page').fill('zzzz');
    await expect(graph(page)).toHaveAttribute('data-shown', '0');
    await expect(main(page).getByRole('note')).toHaveText('No page matches.');
    await page.getByLabel('Find a page').fill('');
    await expect(graph(page)).toHaveAttribute('data-shown', '15');
  });

  t(`a place can be hidden and shown again from the legend, and it is said${tag}`, async ({ page }) => {
    await open(page);
    const company = main(page).getByRole('button', { name: /^Company/ });
    await expect(company).toHaveAttribute('aria-pressed', 'true');
    await company.click();
    await expect(company).toHaveAttribute('aria-pressed', 'false');
    await expect(graph(page)).toHaveAttribute('data-shown', '12');
    await expect(live(page)).toHaveText('Company hidden. 12 pages shown.');
    await company.click();
    await expect(live(page)).toHaveText('Company shown. 15 pages shown.');
  });

  t(`the wheel zooms the drawing and does not scroll the page${tag}`, async ({ page }) => {
    test.skip(!!test.info().project.use.hasTouch, 'a wheel is a computer\'s');
    await open(page);
    await expect.poll(() => hook(page, (h) => h.fitted())).toBe(true);
    const before = await hook(page, (h) => h.camera());
    const box = (await graph(page).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const y = await page.evaluate(() => scrollY);
    await page.mouse.wheel(0, -600);
    await expect.poll(() => hook(page, (h) => h.camera())).toBeLessThan(before);
    expect(await page.evaluate(() => scrollY)).toBe(y);
    await graph(page).focus();
    const mid = await hook(page, (h) => h.camera());
    await page.keyboard.press('+');
    expect(await hook(page, (h) => h.camera())).toBeLessThan(mid);
    await page.keyboard.press('0');
  });

  t(`with reduced motion the layout is made first and nothing spins or moves${tag}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page);
    expect(await hook(page, (h) => h.autoRotate())).toBe(false);
    expect(await hook(page, (h) => h.damping())).toBe(false);
    expect(await hook(page, (h) => h.fitMs())).toBe(0);
    expect(await hook(page, (h) => h.particles(0))).toBe(0);
    const a = await hook(page, (h) => h.position());
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await hook(page, (h) => h.position())).toEqual(a);
  });

  t(`without reduced motion it turns slowly, and framing glides${tag}`, async ({ page }) => {
    await open(page);
    expect(await hook(page, (h) => h.autoRotate())).toBe(true);
    expect(await hook(page, (h) => h.fitMs())).toBe(400);
  });

  t(`switching the theme redraws it in the other look's colours${tag}`, async ({ page }) => {
    await open(page);
    const dark = await hook(page, (h) => h.ground());
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    await expect.poll(() => hook(page, (h) => h.ground())).not.toBe(dark);
    const want = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--bg').trim());
    expect((await hook(page, (h) => h.ground())).toLowerCase()).toBe(want.toLowerCase());
  });

  t(`2,000 pages and 6,000 links are drawn, with few labels${tag}`, async ({ page }) => {
    test.setTimeout(180_000);
    await setState({ shell: 'atlas', graph: 'big' });
    await page.goto('/explore/graph');
    test.skip(!(await canDraw(page)), NO_WEBGL);
    await expect(graph(page)).toHaveAttribute('data-state', 'drawn', { timeout: 120_000 });
    await expect(graph(page)).toHaveAttribute('data-pages', '2000');
    expect(await hook(page, (h) => h.labels())).toBeLessThanOrEqual(80);
    await expect(page.locator('#graph-meta')).toHaveText('2000 pages, 6000 links');
  });

  t(`the browser taking the drawing away leaves the notice and the list${tag}`, async ({ page }) => {
    await open(page);
    await page.evaluate(() => document.querySelector('#graph canvas')!.dispatchEvent(new Event('webglcontextlost', { cancelable: true })));
    await expect(graph(page)).toHaveAttribute('data-state', 'nowebgl');
    await expect(main(page).getByText("This browser can't draw the graph. The list has the same pages and links.")).toBeVisible();
    await expect(page.locator('details.listwrap')).toHaveAttribute('open', '');
  });

  t(`no sideways scroll from 320 to 1280 with the panel open, axe clean${tag}`, async ({ page }) => {
    await open(page);
    await tapAt(page, await at(page, 0));
    await expect(panel(page)).toBeVisible();
    for (const width of [320, 390, 699, 700, 900, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await noSideways(page), `at ${width}`).toBeLessThanOrEqual(0);
      const p = (await panel(page).boundingBox())!;
      const s = (await page.locator('.stage').boundingBox())!;
      expect(p.x, `panel left at ${width}`).toBeGreaterThanOrEqual(s.x - 1);
      expect(p.x + p.width, `panel right at ${width}`).toBeLessThanOrEqual(s.x + s.width + 1);
      expect(p.y + p.height, `panel bottom at ${width}`).toBeLessThanOrEqual(s.y + s.height + 1);
    }
    expect(await axe(page)).toEqual([]);
  });
}

test.describe('the drawing', () => drawTests(test, false));

// With WebGL forced where the browser lets the test do it: Chromium started with software GL switches on (a describe cannot change how the browser starts, so these tests have
// their own browser). Any other engine skips these, with the reason.
const forced = test.extend<object, { browser: Browser }>({
  browser: [async ({ playwright, browserName }, use) => {
    if (browserName !== 'chromium') return void (await use(null as unknown as Browser));
    const b = await playwright.chromium.launch({ args: ['--use-angle=swiftshader', '--use-gl=angle', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--enable-webgl'] });
    await use(b);
    await b.close();
  }, { scope: 'worker' }],
});
forced.describe('the drawing, with WebGL forced where the browser lets the test do it', () => {
  forced.skip(({ browserName }) => browserName !== 'chromium', 'forcing WebGL is a Chromium switch');
  drawTests(forced, true);
});
