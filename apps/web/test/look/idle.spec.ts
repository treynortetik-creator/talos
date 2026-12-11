// The idle amphora scene in a real browser, on the fake-mode build. Speed-independent: the three minutes are shortened by a test
// hook (window.__talosIdleMs) and everything is read from the scene's own state probe (window.__talosIdleProbe), never from a
// wall-clock wait. The scene is frozen at two poses for the screenshots (a person looks at them; they are not baselines).
// IDLE_SHOTS_DIR names a folder to keep them in; without it they go to the test output folder.
import { expect, type Locator, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'

// Chromium on a Mac may fall back to a GL that has no WebGL here; LOOK_ANGLE=1 asks it for the real one (Metal). A Chromium run only.
if (process.env.LOOK_ANGLE)
  test.use({
    launchOptions: {
      args: [
        '--use-angle=metal',
        '--ignore-gpu-blocklist',
        ...(process.env.CI_FLAKE_FILE ? ['--no-proxy-server'] : []),
      ],
    },
  })
// the app's default look (Amphora): the config's Plain start is cleared, as in look.spec.ts
test.use({ storageState: { cookies: [], origins: [] } })

const LAYER = '[data-testid="idle-layer"]'
type Win = {
  __talosIdleMs: number
  __talosIdleFreezeAt?: number
  __talosIdleProbe: { state?: string; frames?: number; costs?: number[] }
  __talosLookQuietMs: number
  __talos: {
    markThreadRead: (...a: unknown[]) => unknown
    store: { setState: (f: (s: Record<string, unknown>) => Record<string, unknown>) => void }
  }
}

/** Before the page loads: a short "three minutes", quick paced build slices, the probe, and (optionally) a frozen scene. */
async function hooks(page: Page, freezeAt?: number) {
  await page.addInitScript((freeze) => {
    const w = window as unknown as Win
    w.__talosIdleMs = 1500
    w.__talosIdleProbe = {}
    w.__talosLookQuietMs = 50
    if (freeze !== undefined) w.__talosIdleFreezeAt = freeze
  }, freezeAt)
}
const state = (page: Page) => page.evaluate(() => (window as unknown as Win).__talosIdleProbe.state)
const probe = (page: Page) => page.evaluate(() => (window as unknown as Win).__talosIdleProbe)
const covered = (page: Page) =>
  expect.poll(() => state(page), { timeout: t(90_000), message: 'the scene covers the page' }).toBe('covered')
const webgl = (page: Page) =>
  page.evaluate(() => {
    const c = document.createElement('canvas')
    return Boolean(c.getContext('webgl2') ?? c.getContext('webgl'))
  })

const row = (i: number, seq: number, text = `Message ${i}`) => ({
  id: `m_idle_${String(i).padStart(3, '0')}`,
  thread_id: 'general',
  seq,
  author: 'agent',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date(Date.now() - (50 - i) * 1000).toISOString(),
})
const setRows = (page: Page, rows: unknown[]) =>
  page.evaluate((r) => {
    const w = window as unknown as Win
    w.__talos.store.setState((s) => ({
      ...s,
      messages: { ...((s.messages as Record<string, unknown[]>) ?? {}), general: r },
      lastSeq: Math.max(Number(s.lastSeq ?? 0), ...(r as Array<{ seq: number }>).map((x) => x.seq)),
    }))
  }, rows)

/** Opens the general thread with a few messages, and takes focus off the composer (a desktop opens a thread with it focused). */
async function openThread(page: Page) {
  await page.goto('/t/general')
  await page.waitForFunction(() => Boolean((window as unknown as Win).__talos))
  await setRows(page, [row(1, 1001), row(2, 1002)])
  await expect(page.getByTestId('timeline').locator('[data-msg-id]').last()).toHaveAttribute(
    'data-msg-id',
    'm_idle_002',
  )
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
}
const composer = (page: Page): Locator => page.locator('[data-testid="composer"] textarea')

test.describe('idle amphora', () => {
  test('after the quiet spell a thread is covered by the scene; it frames the jar, takes no click, and the first input removes it', async ({
    page,
  }, info) => {
    test.slow()
    await hooks(page)
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    await covered(page)
    const layer = page.locator(LAYER)
    await expect(layer).toHaveAttribute('aria-hidden', 'true')
    await expect(layer).toHaveCSS('pointer-events', 'none')
    await expect(layer).toHaveCSS('z-index', '39')
    await expect(layer.locator('canvas')).toBeAttached()
    // the loop starts after the picture has shrunk; no frame is drawn before that, and frames then come on their own
    await expect.poll(async () => (await probe(page)).frames ?? 0, { timeout: t(60_000) }).toBeGreaterThan(24)
    // the measured cost of one draw (JS side), kept for the report; not asserted (it is machine speed)
    const p = await probe(page)
    const costs = [...(p.costs ?? [])].sort((a, b) => a - b)
    const art = await page.evaluate(() =>
      (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .filter((r) => /idle_(atlas|patch)/.test(r.name))
        .reduce((n, r) => n + (r.encodedBodySize || 0), 0),
    )
    console.log(
      `IDLE-METRICS ${info.project.name} ${JSON.stringify({
        frames: p.frames,
        draw_ms_median: costs[Math.floor(costs.length / 2)],
        draw_ms_p95: costs[Math.floor(costs.length * 0.95)],
        art_bytes_fetched: art,
      })}`,
    )
    // the first input: any real movement takes it away at once, and a fresh countdown starts
    await page.mouse.move(40, 40)
    await page.mouse.move(60, 70)
    await expect(layer).toHaveCount(0)
    expect(await state(page)).toBe('waiting')
  })

  test('the first typed key lands in the message box once; a shortcut still runs; Home takes no key', async ({
    page,
  }) => {
    test.slow()
    await hooks(page)
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    await covered(page)
    expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true)
    await page.keyboard.press('x')
    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect(composer(page)).toHaveValue('x')
    await expect(composer(page)).toBeFocused()
    // the second key is typed by the browser itself, into the focused box: still one of each
    await page.keyboard.press('y')
    await expect(composer(page)).toHaveValue('xy')
    // a shortcut while covered runs as a shortcut, and types nothing
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await page.evaluate(() => {
      ;(document.getElementById('main') as HTMLElement).focus()
    })
    await covered(page)
    await page.keyboard.press('ControlOrMeta+k')
    await expect(page.locator(LAYER)).toHaveCount(0)
    // the palette (a desktop shortcut) opens above where the scene was; on a phone the chord is not bound and does nothing
    if ((page.viewportSize()?.width ?? 0) >= 768) await expect(page.getByRole('dialog')).toBeVisible()
    await expect(composer(page)).toHaveValue('xy')
  })

  test('never in the Plain look, and never with reduced motion', async ({ page }) => {
    await hooks(page)
    await page.addInitScript(() => localStorage.setItem('talos-look', 'plain'))
    await page.goto('/t/general')
    await expect.poll(() => state(page)).toBe('off')
    await expect(page.locator(LAYER)).toHaveCount(0)
    await page.addInitScript(() => localStorage.removeItem('talos-look'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.reload()
    await expect.poll(() => state(page)).toBe('off')
    await expect(page.locator(LAYER)).toHaveCount(0)
  })
})
