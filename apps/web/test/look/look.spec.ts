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
/** The bar for the hand-off: how far the last 3D frame may be from the first live frame, over the panel's rectangle. */
const MAX_MEAN_DIFF = 6 // of 255, per colour channel
const MAX_MASCOT_DIFF = 30 // of 255: a blank orange disc against the robot is about twice that
const MAX_SHARE_OVER = 0.1 // of pixels that differ by more than 24 (the aim is 0.03; see the note where it is asserted)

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
/** Waits for a switch that has begun to finish, then forgets it (so the next check sees only what comes after). */
async function playOut(page: Page) {
  await expect.poll(() => seen(page)).toBe(true)
  // the switch waits for its jar (the spec's hook gives it a minute, so a loaded machine is never "late"): so does this
  await expect(page.locator(LAYER)).toHaveCount(0, { timeout: t(30_000) })
  await page.evaluate(() => {
    const w = window as unknown as { __modes: string[]; __seen: boolean }
    w.__modes = []
    w.__seen = false
  })
}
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

const lines = (page: Page) =>
  page.evaluate(() => [...((window as unknown as { __talosLookLines?: string[] }).__talosLookLines ?? [])])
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

/** An in-app tap on a thread: from the list, else the sidebar link on a wide screen or the left menu on a phone. */
async function openThread(page: Page, id: string) {
  const name = new RegExp(`^${id}`, 'i')
  const row = page.getByTestId(`thread-row-${id}`)
  if (await row.isVisible()) {
    await row.click() // the thread list, on a phone
  } else if ((page.viewportSize()?.width ?? 0) < 768) {
    await page.getByRole('button', { name: 'Open menu' }).click()
    await page.getByTestId('phone-menu').getByRole('link', { name }).click()
  } else {
    await page.getByRole('navigation', { name: 'Primary' }).getByRole('link', { name }).click()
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
/** A software GL (SwiftShader, llvmpipe), as a CI machine without a GPU has: frames there take hundreds of ms, so the slow check
 *  rightly falls back, and "every switch is 3D" is not a claim the product makes there. */
const softwareGL = (page: Page) =>
  page.evaluate(() => {
    const gl = (document.createElement('canvas').getContext('webgl2') ??
      document.createElement('canvas').getContext('webgl')) as WebGLRenderingContext | null
    if (!gl) return false
    const ext = gl.getExtension('WEBGL_debug_renderer_info')
    const r = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER))
    return /swiftshader|llvmpipe|software/i.test(r)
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

  test('the hand-off: the last 3D frame and the first live frame at the same rectangle, side by side', async ({
    page,
  }, info) => {
    test.slow()
    await twoThreads(page)
    await watch(page)
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 60_000))
    await page.getByTestId('thread-row-alpha').click()
    const layer = page.locator(LAYER)
    await expect(layer).toBeAttached()
    test.skip(!(await webgl(page)), 'no WebGL here')
    await jarAttached(page)
    // step to the swap: the frame in which the live screen is placed over the flat panel (the panel has just reached the screen's own
    // rectangle). The 3D frame is taken with the live screen hidden, the live frame with it shown: same instant, same rectangle.
    await page.clock.runFor(1100) // leave 500 + turn 700 is 1200 on the switch's own clock, and the jar came a little after its start
    let swapped = false
    for (let i = 0; i < 60 && !swapped; i++) {
      await page.clock.runFor(16)
      swapped = await page.evaluate(() => document.querySelector<HTMLElement>('.app-root')?.style.zIndex === '61')
    }
    expect(swapped).toBe(true)
    await page.evaluate(() => {
      for (const a of document.getAnimations()) {
        a.pause()
        a.currentTime = 0
      }
    })
    const root = page.locator('.app-root').first()
    await root.evaluate((e) => {
      e.style.visibility = 'hidden'
    })
    const before = await page.screenshot()
    await root.evaluate((e) => {
      e.style.visibility = ''
    })
    const after = await page.screenshot()
    const rect = await root.evaluate((e) => {
      const r = e.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height, dpr: devicePixelRatio }
    })
    // the mascot is never on the phone: there is no robot to compare there (and none must be drawn)
    const phone = (page.viewportSize()?.width ?? 0) < 768
    const robots = page.locator('#main .mascot')
    if (phone) await expect(robots).toHaveCount(0)
    const mascot = phone ? null : await robots.first().boundingBox()
    const out = await page.evaluate(
      async ({ a, b, rect, mascot }) => {
        const load = (u: string) =>
          new Promise<HTMLImageElement>((res) => {
            const i = new Image()
            i.onload = () => res(i)
            i.src = `data:image/png;base64,${u}`
          })
        const [ia, ib] = await Promise.all([load(a), load(b)])
        const s = rect.dpr
        const w = Math.max(1, Math.round(rect.w * s))
        const h = Math.max(1, Math.round(rect.h * s))
        const crop = (img: HTMLImageElement) => {
          const c = document.createElement('canvas')
          c.width = w
          c.height = h
          const g = c.getContext('2d') as CanvasRenderingContext2D
          g.drawImage(img, Math.round(rect.x * s), Math.round(rect.y * s), w, h, 0, 0, w, h)
          return { c, d: g.getImageData(0, 0, w, h) }
        }
        const A = crop(ia)
        const B = crop(ib)
        const D = document.createElement('canvas')
        D.width = w
        D.height = h
        const dg = D.getContext('2d') as CanvasRenderingContext2D
        const dd = dg.createImageData(w, h)
        let sum = 0
        let over = 0
        for (let i = 0; i < A.d.data.length; i += 4) {
          const d =
            (Math.abs((A.d.data[i] as number) - (B.d.data[i] as number)) +
              Math.abs((A.d.data[i + 1] as number) - (B.d.data[i + 1] as number)) +
              Math.abs((A.d.data[i + 2] as number) - (B.d.data[i + 2] as number))) /
            3
          sum += d
          if (d > 24) over++
          const v = Math.min(255, d * 4)
          dd.data[i] = dd.data[i + 1] = dd.data[i + 2] = v
          dd.data[i + 3] = 255
        }
        dg.putImageData(dd, 0, 0)
        // the mascot's own area (device pixels, inside the panel's crop)
        let mascotMean = -1
        if (mascot) {
          const mx = Math.max(0, Math.round((mascot.x - rect.x) * s))
          const my = Math.max(0, Math.round((mascot.y - rect.y) * s))
          const mw = Math.min(w - mx, Math.round(mascot.width * s))
          const mh = Math.min(h - my, Math.round(mascot.height * s))
          let ms = 0
          for (let y = my; y < my + mh; y++)
            for (let x = mx; x < mx + mw; x++) {
              const i = (y * w + x) * 4
              ms +=
                (Math.abs((A.d.data[i] as number) - (B.d.data[i] as number)) +
                  Math.abs((A.d.data[i + 1] as number) - (B.d.data[i + 1] as number)) +
                  Math.abs((A.d.data[i + 2] as number) - (B.d.data[i + 2] as number))) /
                3
            }
          mascotMean = mw > 0 && mh > 0 ? ms / (mw * mh) : -1
        }
        const gap = 12
        const sheet = document.createElement('canvas')
        sheet.width = w * 3 + gap * 4
        sheet.height = h + gap * 2 + 24
        const sg = sheet.getContext('2d') as CanvasRenderingContext2D
        sg.fillStyle = '#222'
        sg.fillRect(0, 0, sheet.width, sheet.height)
        sg.fillStyle = '#ddd'
        sg.font = '16px monospace'
        const labels = ['last 3D frame', 'first live frame', 'difference x4']
        ;[A.c, B.c, D].forEach((c, i) => {
          sg.drawImage(c, gap + i * (w + gap), gap + 24)
          sg.fillText(labels[i] as string, gap + i * (w + gap), gap + 14)
        })
        return {
          png: sheet.toDataURL('image/png').split(',')[1] as string,
          meanDiff: sum / (w * h),
          mascotMean,
          shareOver24: over / (w * h),
          w,
          h,
        }
      },
      { a: before.toString('base64'), b: after.toString('base64'), rect, mascot },
    )
    // the header title's zoom: at a point of its beat, the thread's name is big and centred over the screen part way out of its
    // panel; the header's own title is faded meanwhile, and the big name is the header title's copy (same text, same face)
    const title = page.getByTestId('look-title')
    await expect(title).toHaveAttribute('aria-hidden', 'true')
    const bigWord = title.locator('span').first() // the copy holds the word twice, in its two inks
    await expect(bigWord).toHaveText('Alpha')
    await page.evaluate(() => {
      for (const a of document.getAnimations()) a.currentTime = 160
    })
    await expect(page.locator('[data-look-title]:visible', { hasText: 'Alpha' })).toHaveCSS('opacity', '0')
    // (the copy's own width is the header title's untransformed one: the real title is inside the growing view, scaled with it)
    const [big, ownWidth, vp] = await Promise.all([
      bigWord.boundingBox(),
      title.evaluate((e) => Number.parseFloat((e as HTMLElement).style.width)),
      page.evaluate(() => ({ w: innerWidth, h: innerHeight })),
    ])
    if (!big) throw new Error('no title box')
    expect(Math.abs(big.x + big.width / 2 - vp.w / 2)).toBeLessThan(2)
    expect(Math.abs(big.y + big.height / 2 - vp.h / 2)).toBeLessThan(2)
    expect(big.width / ownWidth).toBeCloseTo(Math.min(3, (vp.w * 0.92) / ownWidth), 1)
    const stretch = await page.screenshot()
    // and where it lands: at the end of the shrink (the live view settled by then) the word is on the header title's own box
    await page.evaluate(() => {
      for (const a of document.getAnimations()) a.currentTime = 549
    })
    const [landed, own] = await Promise.all([
      bigWord.boundingBox(),
      page.locator('[data-look-title]:visible', { hasText: 'Alpha' }).boundingBox(),
    ])
    if (!landed || !own) throw new Error('no landing box')
    for (const k of ['x', 'y', 'width', 'height'] as const) expect(Math.abs(landed[k] - own[k])).toBeLessThan(1.5)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(info.outputPath('handoff-title-zoom.png'), stretch)
    writeFileSync(info.outputPath('handoff-full-before.png'), before)
    writeFileSync(info.outputPath('handoff-full-after.png'), after)
    const file = info.outputPath('handoff.png')
    writeFileSync(file, Buffer.from(out.png, 'base64'))
    info.annotations.push({
      type: 'handoff-diff',
      description: `mascot area mean ${out.mascotMean.toFixed(1)}; mean ${out.meanDiff.toFixed(2)} of 255 per channel, ${(out.shareOver24 * 100).toFixed(1)}% of ${out.w}x${out.h} px differ by more than 24`,
    })
    expect(out.meanDiff).toBeLessThan(MAX_MEAN_DIFF)
    // the robot is there before the swap, not a blank disc that fills in at it
    if (!phone) expect(out.mascotMean).toBeGreaterThanOrEqual(0)
    expect(out.mascotMean).toBeLessThan(MAX_MASCOT_DIFF)
    // the share of pixels over 24 is reported, not asserted: it is dominated by the anti-aliasing of text, which the live screen
    // draws afresh at the small size and the 3D scene resamples (about 3% on desktop, 5-6% on the phones)
    expect(out.shareOver24).toBeLessThan(MAX_SHARE_OVER)
    console.log(
      info.project.name,
      'hand-off diff',
      `mean ${out.meanDiff.toFixed(2)}/255, ${(out.shareOver24 * 100).toFixed(1)}% over 24, mascot area ${out.mascotMean.toFixed(1)}, ${out.w}x${out.h}px`,
    )
  })

  test('switching between two threads plays it again, and the new thread is the one shown', async ({ page }, info) => {
    await twoThreads(page)
    await watch(page)
    await openThread(page, 'alpha')
    await playOut(page)
    await openThread(page, 'beta')
    // seen from the page's own observer: a switch that fell back to the 150 ms crossfade (a slow machine) is easy to miss by polling
    await expect.poll(() => seen(page)).toBe(true)
    await expect(page.locator(LAYER)).toHaveCount(0)
    expect((await modes(page)).length).toBeGreaterThan(0)
    await expect(page.getByRole('heading', { name: 'Beta' }).first()).toBeVisible()
    await expect(page).toHaveURL(/\/t\/beta$/)
    // what the panels cost, from the page's own timeline (a person reads these in the report)
    const costs = await page.evaluate(() =>
      Object.fromEntries(
        ['look:layout-read-outgoing', 'look:layout-read-incoming', 'look:panels-drawn', 'look:stage-ready'].map((n) => [
          n,
          Number((performance.getEntriesByName(n).at(-1)?.duration ?? -1).toFixed(2)),
        ]),
      ),
    )
    info.annotations.push({ type: 'panel-costs-ms', description: JSON.stringify(costs) })
    console.log(info.project.name, 'panel costs (ms)', JSON.stringify(costs))
    expect(await page.evaluate(() => performance.getEntriesByName('look:panel-fallback-layout').length)).toBe(0)
  })

  test('a tap during the switch jumps it to its end and is not passed on to the page beneath', async ({ page }) => {
    test.slow()
    await twoThreads(page)
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 60_000))
    await page.getByTestId('thread-row-alpha').click()
    const layer = page.locator(LAYER)
    await expect(layer).toBeAttached()
    test.skip(!(await webgl(page)), 'no WebGL here')
    await jarAttached(page)
    await page.clock.runFor(400)
    // where the composer is on every project: the bottom of the screen. A tap that got through would focus it.
    const size = page.viewportSize() as { width: number; height: number }
    await page.mouse.click(size.width / 2, size.height - 60)
    await expect(layer).toHaveCount(0)
    await expect(page).toHaveURL(/\/t\/alpha$/)
    await expect(page.getByRole('heading', { name: 'Alpha' }).first()).toBeVisible()
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('TEXTAREA')
    await expect(page.locator('.app-root').first()).toHaveCSS('pointer-events', 'auto')
  })

  test('browser back is not a tap: no layer', async ({ page }) => {
    await twoThreads(page)
    await watch(page)
    await openThread(page, 'alpha')
    await playOut(page)
    await page.goBack()
    await expect(page).toHaveURL(/\/threads$/)
    expect(await seen(page)).toBe(false)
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

  test('3D that cannot start falls back to the crossfade, and stays there', async ({ page }) => {
    await page.addInitScript(() => {
      const real = HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
        if (/webgl/i.test(kind)) return null
        return (real as (...a: unknown[]) => unknown).call(this, kind, ...rest) as never
      } as typeof real
    })
    await twoThreads(page)
    await watch(page)
    await page.getByTestId('thread-row-alpha').click()
    // the layer may come and go between two DOM polls on a loaded machine (a crossfade is short): the page's own record says it came
    await expect.poll(() => seen(page)).toBe(true)
    await expect(page.locator(LAYER)).toHaveCount(0, { timeout: t(30_000) })
    // (the kept stage is built in idle time and fails then; a tap that comes first finds it not built: either way, the crossfade)
    expect((await modes(page)).at(-1)).toBe('crossfade')
    await expect(page.locator('canvas')).toHaveCount(0)
    // the next switch does not try again: crossfade from the start
    await page.evaluate(() => ((window as unknown as { __modes: string[] }).__modes = []))
    await openThread(page, 'beta')
    await expect.poll(() => modes(page)).toEqual(['crossfade'])
    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Beta' }).first()).toBeVisible()
  })

  test('during a switch the picture of the old screen answers to no name: one composer by label, role or placeholder, no labels or ids in the copy', async ({
    page,
  }) => {
    await twoThreads(page)
    await watch(page)
    await openThread(page, 'alpha')
    await playOut(page)
    await expect(page.getByLabel('Message', { exact: true })).toHaveCount(1)
    // stop the page's clock mid-switch: the layer, with its picture of alpha, is on screen over beta
    await page.clock.install()
    await page.clock.pauseAt(new Date(Date.now() + 60_000))
    await openThread(page, 'beta')
    const layer = page.locator(LAYER)
    await expect(layer).toBeAttached()
    // the picture is there (it shows alpha's text)...
    await expect(layer.getByText('Alpha', { exact: false }).first()).toBeAttached()
    // ...but no query finds a control in it: the live composer is the only one, by label, role, placeholder or id
    await expect(page.getByLabel('Message', { exact: true })).toHaveCount(1)
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(1)
    await expect(page.getByPlaceholder('Message', { exact: false })).toHaveCount(1)
    const inCopy = await layer.evaluate((l) => ({
      labelled: l.querySelectorAll(
        '[aria-label],[aria-labelledby],[aria-describedby],[placeholder],[title],[alt],[name],[for],label',
      ).length,
      ids: l.querySelectorAll('[id],[data-testid]').length,
      inert: (l.querySelector('[inert]') ?? null) !== null,
    }))
    expect(inCopy).toEqual({ labelled: 0, ids: 0, inert: true })
    // and it still looks the same: the empty composer's hint ("Message ...") is shown, as the copy's value
    expect(await layer.locator('textarea').first().inputValue()).toMatch(/^Message /)
    // End the switch with a tap, as the owner can: it ends at once, whatever the GL. (Stepping the paused clock to its end instead
    // left Chromium on a slow, software GL waiting for its panels, which are drawn by real work between clock steps.)
    await layer.dispatchEvent('pointerup')
    await expect(layer).toHaveCount(0)
    await expect(page.getByLabel('Message', { exact: true })).toHaveCount(1)
  })

  test('the stage is never built while the owner scrolls or a reply streams: only once the page is quiet, in slices', async ({
    page,
  }) => {
    test.slow()
    // a quiet spell of 5 s here: the activity below comes every 250 ms, so no machine is slow enough to see a spell in it
    await page.addInitScript(() => {
      ;(window as unknown as { __talosLookQuietMs: number }).__talosLookQuietMs = 5000
    })
    await page.goto('/t/general')
    test.skip(!(await webgl(page)), 'no WebGL here')
    await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
    // a thread long enough to scroll, set through the app's own store (as the fake relay would deliver it)
    const row = (i: number, text?: string) => ({
      id: `m_seed_${String(i).padStart(4, '0')}`,
      thread_id: 'general',
      seq: 1000 + i,
      author: i % 3 ? 'agent' : 'owner',
      kind: 'text',
      text: text ?? `Sample message ${i}. ${'Long enough to wrap on a phone and fill the thread. '.repeat(2)}`,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(Date.now() - (500 - i) * 1000).toISOString(),
    })
    /** Sets the thread's rows; `stamp` also records the moment in the page, just before the change (never after it). */
    const setRows = (rows: unknown[], stamp = false) =>
      page.evaluate(
        ({ r, stamp }) => {
          type Store = { setState: (f: (s: Record<string, unknown>) => Record<string, unknown>) => void }
          const w = window as unknown as { __talos: { store: Store }; __activity?: number[] }
          if (stamp) w.__activity = [...(w.__activity ?? []), performance.now()]
          w.__talos.store.setState((s) => ({
            messages: { ...((s.messages as Record<string, unknown[]>) ?? {}), general: r },
          }))
        },
        { r: rows, stamp },
      )
    const base = Array.from({ length: 40 }, (_, i) => row(i))
    await setRows(base)
    const tl = page.getByTestId('timeline')
    await expect(tl.locator('[data-msg-id]').last()).toHaveAttribute('data-msg-id', 'm_seed_0039')
    // every scroll and every step of the stream is stamped in the page, just before it happens
    // the owner scrolls for 6 s (each step a real scroll of the thread), then a reply streams for 6 s
    for (let i = 0; i < 24; i++) {
      await tl.evaluate((el, n) => {
        el.scrollTop = n % 2 ? 0 : el.scrollHeight
        const w = window as unknown as { __activity?: number[] }
        w.__activity = [...(w.__activity ?? []), performance.now()]
      }, i)
      // timing-ok: the activity's own interval, the behaviour under test: far under the 5 s quiet spell set above
      await page.waitForTimeout(250)
    }
    for (let i = 1; i <= 24; i++) {
      await setRows([...base, row(40, `Starting. ${'More words arrive as the reply streams in. '.repeat(i)}`)], true)
      // timing-ok: the activity's own interval, the behaviour under test: far under the 5 s quiet spell set above
      await page.waitForTimeout(250)
    }
    // quiet now: the build comes, one slice per task
    await expect
      .poll(() => page.evaluate(() => performance.getEntriesByName('look:warm-stage').length), { timeout: t(60_000) })
      .toBe(1)
    const seen = await page.evaluate(() => ({
      activity: (window as unknown as { __activity: number[] }).__activity,
      slices: performance.getEntriesByName('look:warm-slice').map((m) => m.startTime),
    }))
    expect(seen.activity).toHaveLength(48)
    expect(seen.slices.length).toBeGreaterThanOrEqual(8) // renderer, jar (it waits again before it is put together), four uploads, the shaders, one draw
    // The rule itself, whatever the machine's speed: no slice of the build starts within the quiet spell after any activity.
    // (A machine that stalled for 5 s between two steps above would see a real quiet spell, and a slice there is right.)
    const QUIET = 5000
    for (const m of seen.slices) for (const a of seen.activity) expect(m < a || m >= a + QUIET).toBe(true)
  })

  test('the 3D chunk and its texture files are fetched when the page is idle, once each, never again at the switch', async ({
    page,
  }) => {
    const urls: string[] = []
    page.on('request', (r) => urls.push(r.url()))
    await page.goto('/threads')
    await expect.poll(() => urls.some((u) => /\/engine-[^/]*\.js$/.test(u))).toBe(true)
    // the textures come with it, in the same idle slot: a cold first switch is not left waiting on them
    await expect.poll(() => ['albedo_', 'orm_', 'normal_'].every((n) => urls.some((u) => u.includes(n)))).toBe(true)
    const before = urls.length
    await makeThread(page, 'Alpha')
    await engineReady(page)
    await page.getByTestId('thread-row-alpha').click()
    await expect(page.getByRole('heading', { name: 'Alpha' }).first()).toBeVisible()
    // (a request for a file already in the browser's cache still shows here, so what is checked is that the files were asked for
    // at idle, before any switch: `before` is taken while the page is still on the list)
    expect(before).toBeGreaterThan(0)
    expect(urls.filter((u) => /\/engine-[^/]*\.js$/.test(u))).toHaveLength(1)
  })

  // ---- the kept stage and the debug line ----

  async function debugThreads(page: Page) {
    await page.goto('/threads?lookdebug=1') // the URL turns the debug line on, and keeps it on
    await makeThread(page, 'Alpha')
    await makeThread(page, 'Beta')
    await engineReady(page)
  }

  /** One switch to `id`; returns the lines it wrote (one, when all is as it should be). */
  async function switchTo(page: Page, id: string): Promise<string[]> {
    const before = (await lines(page)).length
    await openThread(page, id)
    await expect(page).toHaveURL(new RegExp(`/t/${id}$`))
    await expect.poll(async () => (await lines(page)).length, { timeout: t(15_000) }).toBeGreaterThan(before)
    await expect(page.locator(LAYER)).toHaveCount(0)
    return (await lines(page)).slice(before)
  }

  async function fiveInARow(page: Page, info: { project: { name: string } }) {
    await debugThreads(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    test.skip(
      await softwareGL(page),
      'software GL here: the slow check correctly falls back (run with LOOK_ANGLE=1 on a Mac for a real GPU)',
    )
    await warmReady(page)
    const got: string[] = []
    for (const id of ['alpha', 'beta', 'alpha', 'beta', 'alpha']) {
      const l = await switchTo(page, id)
      got.push(...l)
      expect(l).toHaveLength(1)
      // every switch is the jar; a slow one (one strike) still is: only two in a row end it
      expect(l[0]).toMatch(/^look path=3d why=(ok|slow-strike) /)
    }
    expect(got).toHaveLength(5)
    // the stage was built once for all five (not once each), and the badge shows the last line
    expect(await warmBuilds(page)).toBe(1)
    await expect(page.getByTestId('look-debug-badge')).toHaveText(got[4] as string)
    await expect(page.getByTestId('look-debug-badge')).toHaveAttribute('aria-hidden', 'true')
    console.log(info.project.name, 'five switches:', got.join(' | '))
  }

  test('five switches in a row all play the 3D jar, on one kept stage (debug line)', async ({ page }, info) => {
    test.skip(!process.env.LOOK_REAL_SPEED, 'real-speed proof only (LOOK_REAL_SPEED=1): machine speed decides it')
    test.slow()
    await fiveInARow(page, info)
  })

  test('the same with the CPU slowed four times (Chromium only: WebKit has no throttle)', async ({
    page,
    browserName,
  }, info) => {
    test.skip(!process.env.LOOK_REAL_SPEED, 'real-speed proof only (LOOK_REAL_SPEED=1): machine speed decides it')
    test.skip(browserName !== 'chromium', 'CDP CPU throttling is Chromium only')
    test.slow()
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.LOOK_THROTTLE ?? 4) })
    await fiveInARow(page, info)
  })

  test('a switch while the stage is released (page hidden) is a crossfade for that switch only; the next idle slot builds it again', async ({
    page,
  }) => {
    test.slow()
    await debugThreads(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    await warmReady(page)
    const visibility = (hidden: boolean) =>
      page.evaluate((h) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => h })
        document.dispatchEvent(new Event('visibilitychange'))
      }, hidden)
    await visibility(true) // released: the GPU memory goes back
    const first = await switchTo(page, 'alpha')
    expect(first[0]).toMatch(/^look path=crossfade why=not-ready /)
    await visibility(false) // back: the next idle slot builds it again
    await expect.poll(() => warmBuilds(page), { timeout: t(20_000) }).toBe(2)
    const second = await switchTo(page, 'beta')
    // 3D again on the rebuilt stage (speed can't make it slow or late here: the beforeEach overrides)
    expect(second[0]).toMatch(/^look path=3d why=ok /)
  })

  // skip: QUARANTINED 2026-12-11, [pixel] the Alpha heading was not visible after the row tap in the 0.1.19 six (d212b049b, run 48789843649), green on 11feea3ad and no release commit touches web; FOLLOWUPS Q-LKD, fixer Lemnos
  test.skip('the debug line is off unless asked for: no badge, no lines', async ({ page }) => {
    await twoThreads(page)
    await page.getByTestId('thread-row-alpha').click()
    await expect(page.getByRole('heading', { name: 'Alpha' }).first()).toBeVisible()
    expect(await lines(page)).toEqual([])
    await expect(page.getByTestId('look-debug-badge')).toHaveCount(0)
  })
})
