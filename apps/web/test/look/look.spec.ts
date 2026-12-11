// The Amphora look in a real browser, on the fake-mode build. Screenshots are NOT baselines (it is motion): three frames per
// project (leaving, turning, arriving) go to the test output folder for a person to look at.
import { expect, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'

// Chromium on a Mac may fall back to a GL that has no WebGL here; LOOK_ANGLE=1 asks it for the real one (Metal) so the 3D path can be
// proved. Set only for a Chromium run: WebKit takes no such flags.
if (process.env.LOOK_ANGLE)
  test.use({
    launchOptions: {
      // replaces the project's args whole, so it keeps CI's own flag (scripts/ci-flake-reporters.test.ts)
      args: [
        '--use-angle=metal',
        '--ignore-gpu-blocklist',
        ...(process.env.CI_FLAKE_FILE ? ['--no-proxy-server'] : []),
      ],
    },
  })

// The look's own spec runs on the app's default look (Amphora): the config's Plain start (playwright.config.ts) is cleared here.
test.use({ storageState: { cookies: [], origins: [] } })

const LAYER = '[data-testid="look-layer"]'
/** Records every mode the layer had, and whether it ever appeared, from the page's side. */
async function watch(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __modes: string[]; __seen: boolean }
    w.__modes = []
    w.__seen = false
    new MutationObserver(() => {
      for (const l of document.querySelectorAll('[data-testid="look-layer"]')) {
        w.__seen = true
        const m = l.getAttribute('data-look-mode') ?? ''
        if (w.__modes.at(-1) !== m) w.__modes.push(m)
      }
    }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-look-mode'] })
  })
}
const modes = (page: Page) => page.evaluate(() => (window as unknown as { __modes: string[] }).__modes)
const seen = (page: Page) => page.evaluate(() => (window as unknown as { __seen: boolean }).__seen)

async function makeThread(page: Page, name: string) {
  await page.locator('main').getByTestId('new-thread').click()
  await page.getByTestId('thread-settings').getByLabel('Name').fill(name)
  await page.getByRole('button', { name: 'Create thread' }).click()
  await expect(page.getByTestId(`thread-row-${name.toLowerCase()}`)).toBeVisible()
}

/**
 * The 3D chunk is fetched when the page is idle; a switch before it is ready is a plain one (no layer at all), so wait for it. Ready
 * is the app's own mark, set once the chunk has been run: the file's last byte arriving is not enough, a slow machine (a software-
 * rendered Linux runner) can take a long moment between the two.
 */
const engineReady = (page: Page) =>
  expect
    .poll(() => page.evaluate(() => performance.getEntriesByName('look:engine-ready').length), { timeout: t(20_000) })
    .toBeGreaterThan(0)

/** The kept stage is built once, in a second idle slot after the first paint. */
const warmBuilds = (page: Page) => page.evaluate(() => performance.getEntriesByName('look:warm-stage').length)
const warmReady = (page: Page) => expect.poll(() => warmBuilds(page), { timeout: t(20_000) }).toBeGreaterThan(0)
const canWebgl = (page: Page) =>
  page.evaluate(() => {
    const c = document.createElement('canvas')
    return Boolean(c.getContext('webgl2') ?? c.getContext('webgl'))
  })

async function twoThreads(page: Page, opts: { engine?: boolean } = { engine: true }) {
  await page.goto('/threads')
  await makeThread(page, 'Alpha')
  await makeThread(page, 'Beta')
  if (opts.engine) {
    await engineReady(page)
    // a switch before the kept stage is built is a crossfade (for that switch only): wait for it, where this browser has WebGL
    if (await canWebgl(page)) await warmReady(page)
  }
}

/**
 * With the page's clock paused, the new screen's short settle before its panel is read is a timer that only moves when told: step it
 * in small pieces until the jar's panels are drawn (far inside the wait the switch gives them before it gives up).
 */
async function jarAttached(page: Page) {
  await expect
    .poll(
      async () => {
        await page.clock.runFor(30)
        return page.locator(`${LAYER} canvas[data-look-ready="1"]`).count()
      },
      // as long as the switch itself may wait for its jar here (the spec's stage-wait hook: a minute), so load is never "late"
      { timeout: t(60_000) },
    )
    .toBeGreaterThan(0)
}

const webgl = (page: Page) =>
  page.evaluate(() => {
    const c = document.createElement('canvas')
    return Boolean(c.getContext('webgl2') ?? c.getContext('webgl'))
  })
test.describe('Amphora', () => {
  // Speed-independent in the gate: no switch is "slow" or "late" by machine speed (those rules are unit-tested on a fake clock).
  // LOOK_REAL_SPEED=1 leaves the real rules on, for the manual proof on real GL (with LOOK_ANGLE=1 on a Mac).
  test.beforeEach(async ({ page }) => {
    if (process.env.LOOK_REAL_SPEED) return
    await page.addInitScript(() => {
      const w = window as unknown as { __talosLookSlowFrameMs: number; __talosLookStageWaitMs: number }
      w.__talosLookSlowFrameMs = 1e9
      w.__talosLookStageWaitMs = 60_000
    })
  })

  test('a tap from the thread list plays the switch, then the thread is there and usable', async ({ page }, info) => {
    test.slow() // software GL makes each full-size screenshot take seconds on a phone-sized page
    await twoThreads(page)
    await watch(page)
    // the page's own clock is stepped by hand, so three frames can be taken at fixed points of the switch (leaving, turning,
    // arriving) however slow a screenshot is
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 60_000))
    await page.getByTestId('thread-row-alpha').click()
    const layer = page.locator(LAYER)
    await expect(layer).toBeAttached()
    const gl = await webgl(page)
    // the jar is on screen from the first moment (the clock has not moved: its panels cannot be drawn yet), not a black void
    if (gl) {
      await expect(layer.locator('canvas')).toBeAttached()
      await expect(layer.locator('canvas')).not.toHaveAttribute('data-look-ready', '1')
      await jarAttached(page)
    } // the jar's panels are drawn in real time, after a short settle on the page's own timer
    await page.clock.runFor(300)
    await page.screenshot({ path: info.outputPath('frame-1-leave.png') })
    await page.clock.runFor(700)
    await page.screenshot({ path: info.outputPath('frame-2-turn.png') })
    await page.clock.runFor(450)
    await page.screenshot({ path: info.outputPath('frame-3-arrive.png') })
    await page.clock.runFor(1500)
    await expect(layer).toHaveCount(0)
    const m = await modes(page)
    if (gl) expect(m).toEqual(['amphora'])
    else expect(m).toEqual(['amphora', 'crossfade'])
    // the real thread is on screen, not moved or faded, and typing works
    await expect(page.getByRole('heading', { name: 'Alpha' }).first()).toBeVisible()
    const root = page.locator('.app-root')
    await expect(root).toHaveCSS('transform', 'none')
    const box = page.getByRole('textbox').first()
    await box.click()
    await expect(box).toBeFocused()
    // nothing is left behind: no layer, no canvas, no leftover styles; the header title's zoom has landed and its copy is gone
    await expect(page.locator('canvas')).toHaveCount(0)
    await expect(page.getByTestId('look-title')).toHaveCount(0)
    await expect(page.locator('[data-look-title]:visible', { hasText: 'Alpha' })).toHaveCSS('opacity', '1')
    expect(await root.evaluate((e) => (e as HTMLElement).style.cssText)).not.toContain('z-index')
  })

  test('Reduce Motion is a short crossfade with no 3D', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await twoThreads(page, { engine: false })
    await watch(page)
    // nothing moves under Reduce Motion: the header title's zoom never shows
    await page.evaluate(() => {
      const w = window as unknown as { __zoomed: boolean }
      w.__zoomed = false
      new MutationObserver(() => {
        if (document.querySelector('[data-testid="look-title"]')) w.__zoomed = true
      }).observe(document.body, { childList: true, subtree: true })
    })
    await page.getByTestId('thread-row-alpha').click()
    await expect(page.locator(LAYER)).toBeAttached()
    await expect(page.locator(LAYER)).toHaveCount(0)
    expect(await modes(page)).toEqual(['crossfade'])
    await expect(page.getByRole('heading', { name: 'Alpha' }).first()).toBeVisible()
    expect(await page.evaluate(() => (window as unknown as { __zoomed: boolean }).__zoomed)).toBe(false)
  })

  test('Plain shows no layer at all, and the choice is still there after a reload', async ({ page }) => {
    await page.goto('/settings/appearance')
    await expect(page.getByRole('radio', { name: 'Amphora' })).toHaveAttribute('aria-checked', 'true')
    await page.getByRole('radio', { name: 'Plain' }).click()
    await page.reload()
    await expect(page.getByRole('radio', { name: 'Plain' })).toHaveAttribute('aria-checked', 'true')
    await twoThreads(page, { engine: false })
    await watch(page)
    await page.getByTestId('thread-row-alpha').click()
    await expect(page.getByRole('heading', { name: 'Alpha' }).first()).toBeVisible()
    expect(await seen(page)).toBe(false)
  })
})
