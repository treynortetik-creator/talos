// A clip of the idle scene on desktop, for a person to watch: it covers a thread, the figures pass the cup, the camera pulls back and
// the jar turns. Speed-independent: the clip is ended when the scene's own clock (the state probe) has got to the turn, never after
// a wait. Kept at IDLE_SHOTS_DIR/idle-desktop.webm (or the test output folder). Not a baseline.
import { expect, test } from '@playwright/test'
import { t } from '@talos-app/testkit'
import { TURN_START_S } from '../../src/features/look/idle/timeline.ts'

test.use({ storageState: { cookies: [], origins: [] }, video: { mode: 'on', size: { width: 1280, height: 800 } } })

test('the idle scene, recorded: cover, the cup passed, the pull-back, the turn', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop', 'one clip, on desktop')
  test.setTimeout(t(240_000)) // both waits are on the scene's own clock
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>
    w.__talosIdleMs = 1500
    w.__talosIdleProbe = {}
    w.__talosLookQuietMs = 50
  })
  await page.goto('/t/general')
  const gl = await page.evaluate(() => Boolean(document.createElement('canvas').getContext('webgl2')))
  test.skip(!gl, 'no WebGL here')
  const probe = () =>
    page.evaluate(() => (window as unknown as { __talosIdleProbe: { state?: string; t?: number } }).__talosIdleProbe)
  await expect.poll(async () => (await probe()).state, { timeout: t(90_000) }).toBe('covered')
  // the scene's own clock: three seconds into the turn
  await expect.poll(async () => (await probe()).t ?? 0, { timeout: t(90_000) }).toBeGreaterThan(TURN_START_S + 3)
  await page.mouse.move(100, 100)
  await page.mouse.move(140, 160)
  await expect(page.locator('[data-testid="idle-layer"]')).toHaveCount(0)
  const video = page.video()
  await page.close()
  const dir = process.env.IDLE_SHOTS_DIR
  await video?.saveAs(dir ? `${dir}/idle-desktop.webm` : info.outputPath('idle-desktop.webm'))
})
