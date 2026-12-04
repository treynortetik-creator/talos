// The idle amphora scene in a real browser, on the fake-mode build. Speed-independent: the three minutes are shortened by a test
// hook (window.__talosIdleMs) and everything is read from the scene's own state probe (window.__talosIdleProbe), never from a
// wall-clock wait. The scene is frozen at two poses for the screenshots (a person looks at them; they are not baselines).
// IDLE_SHOTS_DIR names a folder to keep them in; without it they go to the test output folder.
import { expect, type Locator, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'
import { IDLE_LAYER_Z } from '../../src/features/look/idle/layer.ts'
import { PLAY_START_S } from '../../src/features/look/idle/timeline.ts'
import { OVERLAY_LAYER } from '../../src/ui/layers.ts'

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
// by tag, not role: a dialog above the page hides the page's own boxes from the role tree
// the scene's own times (idle/timeline.ts): the opening pose is the start of the rig loop, the hand-off is 1.5 s into it
const OPENING_S = PLAY_START_S
const HANDOFF_S = PLAY_START_S + 1.5

/** The share of pixels in the middle of the screen (the patch) that differ by more than 24 of 255 between two screenshots. */
const diffShare = (page: Page, a: Buffer, b: Buffer) =>
  page.evaluate(
    async ({ a64, b64 }) => {
      const load = (u: string) =>
        new Promise<HTMLImageElement>((res) => {
          const i = new Image()
          i.onload = () => res(i)
          i.src = `data:image/png;base64,${u}`
        })
      const [ia, ib] = await Promise.all([load(a64), load(b64)])
      const w = ia.naturalWidth
      const h = ia.naturalHeight
      const x0 = Math.round(w * 0.1)
      const y0 = Math.round(h * 0.2)
      const cw = Math.round(w * 0.8)
      const ch = Math.round(h * 0.6)
      const read = (img: HTMLImageElement) => {
        const c = document.createElement('canvas')
        c.width = cw
        c.height = ch
        const g = c.getContext('2d') as CanvasRenderingContext2D
        g.drawImage(img, x0, y0, cw, ch, 0, 0, cw, ch)
        return g.getImageData(0, 0, cw, ch).data
      }
      const da = read(ia)
      const db = read(ib)
      let over = 0
      for (let i = 0; i < da.length; i += 4) {
        const d =
          (Math.abs((da[i] as number) - (db[i] as number)) +
            Math.abs((da[i + 1] as number) - (db[i + 1] as number)) +
            Math.abs((da[i + 2] as number) - (db[i + 2] as number))) /
          3
        if (d > 24) over++
      }
      return over / (cw * ch)
    },
    { a64: a.toString('base64'), b64: b.toString('base64') },
  )

/** Two animation frames: what the page needs to have painted (and run its own paint-time checks) before a "nothing happened" check. */
const painted = (page: Page) =>
  page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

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

  test('frozen at the opening and at the hand-off: the figures really moved, measured in the patch area; both shots are kept', async ({
    page,
    context,
  }, info) => {
    test.slow()
    const shot = async (pg: Page, name: string) => {
      await covered(pg)
      // frozen: one draw, no loop
      expect((await probe(pg)).frames).toBe(1)
      await expect(pg.locator(`${LAYER} canvas`)).toBeAttached()
      const dir = process.env.IDLE_SHOTS_DIR
      const file = dir ? `${dir}/${info.project.name}-${name}.png` : info.outputPath(`${name}.png`)
      return pg.screenshot({ path: file })
    }
    await hooks(page, OPENING_S)
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    const opening = await shot(page, 'a-opening')
    const second = await context.newPage()
    await hooks(second, HANDOFF_S)
    await openThread(second)
    const handoff = await shot(second, 'b-handoff')
    // the middle of the screen is the patch at the close view; where the cup and arms move, pixels change
    const same = await diffShare(page, opening, opening)
    const moved = await diffShare(page, opening, handoff)
    expect(same).toBe(0) // the measure itself: a shot against itself differs nowhere
    expect(moved).toBeGreaterThan(0.002) // the hand-off is not the opening pose
    await second.close()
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

  test('Home is covered too, and a key there is not typed anywhere', async ({ page }) => {
    test.slow()
    await hooks(page)
    await page.goto('/')
    test.skip(!(await webgl(page)), 'no WebGL here')
    await covered(page)
    await page.keyboard.press('x')
    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect(page.locator('input:focus, textarea:focus')).toHaveCount(0)
  })

  test('read receipts are paused while covered and re-checked once uncovered; only a new message id wakes it', async ({
    page,
  }) => {
    test.slow()
    await hooks(page)
    await page.addInitScript(() => {
      // count every read receipt the page sends
      const w = window as unknown as Win & { __marks: number }
      w.__marks = 0
      const tick = setInterval(() => {
        if (!w.__talos) return
        clearInterval(tick)
        const orig = w.__talos.markThreadRead.bind(w.__talos)
        w.__talos.markThreadRead = (...a: unknown[]) => {
          w.__marks++
          return orig(...a)
        }
      }, 5)
    })
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    const marks = () => page.evaluate(() => (window as unknown as { __marks: number }).__marks)
    await expect.poll(marks).toBeGreaterThan(0) // opened and read, as always
    await covered(page)
    const before = await marks()
    // an edit of the same message (new sequence number, as a correction arrives) and a duplicate: not news, the scene stays,
    // and the page's own read check runs into the covered flag and sends nothing
    await setRows(page, [row(1, 1001), row(2, 1005, 'Message 2, edited')])
    await setRows(page, [row(1, 1001), row(2, 1005, 'Message 2, edited')])
    expect(await state(page)).toBe('covered')
    await expect(page.locator(LAYER)).toHaveCount(1)
    await painted(page) // the page's own paint-time read check has had its chance to run
    expect(await marks()).toBe(before)
    // a new message id wakes it; once the thread has painted uncovered, the read check runs and reads up to the newest
    await setRows(page, [row(1, 1001), row(2, 1005, 'Message 2, edited'), row(3, 1006)])
    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect.poll(marks, { timeout: t(15_000) }).toBeGreaterThan(before)
  })

  test('a dialog opening takes the scene away and shows above it: the layer is under the dialogs by z-index', async ({
    page,
  }) => {
    test.slow()
    await hooks(page)
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    await covered(page)
    // the real dialogs' layer (ui/layers.ts, "z-40") is above the scene's
    expect(IDLE_LAYER_Z).toBeLessThan(Number(OVERLAY_LAYER.replace('z-', '')))
    // a portal like Radix's appends a dialog to the body: that wakes the scene and the dialog is what shows
    await page.evaluate(
      (z) => {
        const d = document.createElement('div')
        d.setAttribute('role', 'dialog')
        d.setAttribute('aria-label', 'A dialog')
        d.style.cssText = `position:fixed;inset:20% 20%;z-index:${z};background:#fff;color:#000`
        d.textContent = 'dialog'
        document.body.append(d)
      },
      Number(OVERLAY_LAYER.replace('z-', '')),
    )
    await expect(page.locator(LAYER)).toHaveCount(0)
    await expect(page.getByRole('dialog', { name: 'A dialog' })).toBeVisible()
    expect(await state(page)).toBe('waiting')
  })

  test('a hidden page ends the scene; visible again starts a fresh countdown that covers once more', async ({
    page,
  }) => {
    test.slow()
    await hooks(page)
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    await covered(page)
    const setHidden = (hidden: boolean) =>
      page.evaluate((h) => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => h })
        document.dispatchEvent(new Event('visibilitychange'))
      }, hidden)
    await setHidden(true)
    await expect(page.locator(LAYER)).toHaveCount(0)
    expect(await state(page)).toBe('off')
    await setHidden(false)
    expect(await state(page)).toBe('waiting') // counting again from now
    await covered(page)
    await expect(page.locator(LAYER)).toHaveCount(1)
  })

  test('a new card id anywhere wakes it; the same card again does not', async ({ page }) => {
    test.slow()
    await hooks(page)
    await openThread(page)
    test.skip(!(await webgl(page)), 'no WebGL here')
    const addCard = (id: string) =>
      page.evaluate((cid) => {
        const w = window as unknown as Win
        w.__talos.store.setState((s) => {
          const cards = (s.cards as Array<{ id: string }>) ?? []
          const card = {
            id: cid,
            thread_id: 'elsewhere',
            kind: 'email',
            title: 'Reply to the venue',
            destination: [{ label: 'To', value: 'events@example.com' }],
            body: 'Hello',
            body_format: 'plain',
            fields: [],
            attachments: [],
            primary_label: 'Send',
            kill_label: 'Kill draft',
            allow_edit: false,
            allow_revise: false,
            risk: 'low',
            origin: 'chat',
            payload_hash: `sha256:${'0'.repeat(64)}`,
            state: 'pending',
            created_at: new Date().toISOString(),
            expires_at: '2099-01-01T00:00:00.000Z',
          }
          return { ...s, cards: [...cards.filter((c) => c.id !== cid), card] }
        })
      }, id)
    await covered(page)
    await addCard('c_idle_one')
    await expect(page.locator(LAYER)).toHaveCount(0)
    expect(await state(page)).toBe('waiting')
    await covered(page)
    await addCard('c_idle_one') // the same id delivered again
    expect(await state(page)).toBe('covered')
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
