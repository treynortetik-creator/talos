// The Browser panel in a real browser (iphone, pixel and desktop projects), under the relay's REAL Content-Security-Policy, against the
// fake client's made-up browser (src/lib/fakeBrowser.ts): open it from the menu, the live frame is drawn on the canvas and every frame is
// acked, a click lands on the right FRAME pixel through the letterbox (a click on a bar sends nothing), typing and Enter, a wheel or a
// one-finger drag, nav, back, the tabs, and Close. A screenshot of the panel (and the phone with its keyboard up) goes to the test's
// output folder, and to BROWSER_SHOTS_DIR when that is set.

import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { appCsp } from '@talos-app/protocol'
import { statusOf } from '../health/status.ts'
import { proxyFailures, proxyWithCsp } from '../helpers/csp-route.ts'
import { openPhoneMenu } from '../helpers/phone.ts'

type Sent = Array<{ type: string; upto?: number }>
type Ev = {
  type: string
  x?: number
  y?: number
  s?: string
  key?: string
  down?: boolean
  dy?: number
  mods?: string[]
}
const fake = <T>(page: Page, pick: 'inputs' | 'sent' | 'tabs'): Promise<T> =>
  page.evaluate(
    (k) =>
      JSON.parse(
        JSON.stringify(
          (window as unknown as { __talos: { fakeBrowser: Record<string, unknown> } }).__talos.fakeBrowser[k],
        ),
      ),
    pick,
  )
const inputs = (page: Page) => fake<Array<{ n: number; ev: Ev }>>(page, 'inputs')

async function expectAxeClean(page: Page) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0)
    const res = await new AxeBuilder({ page }).analyze()
    const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
    expect(
      bad.map((v) => `${scheme}: ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`),
      `axe ${scheme}`,
    ).toEqual([])
  }
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
}

const problems: string[] = []
/**
 * An inline <style> the app's CSP refuses is allowed only inside a window of its own: WebKit's screenshot puts one in the page, and the
 * phone menu's sheet (its scroll lock) puts one in on every browser. Anything outside those index ranges fails the test.
 */
type Window = { csp: [number, number]; con: [number, number]; always: boolean }
let windows: Window[] = []
test.beforeEach(async ({ page, baseURL }) => {
  problems.length = 0
  windows = []
  await page.route('**/*', (route) => proxyWithCsp(route, appCsp(new URL(baseURL as string).origin)))
  await page.route('**/api/status', (route) => route.fulfill({ json: statusOf() }))
  await page.addInitScript(() => {
    ;(window as unknown as { __csp: string[] }).__csp = []
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { __csp: string[] }).__csp.push(`${e.violatedDirective} ${e.blockedURI} ${e.sample}`),
    )
  })
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && problems.push(`console: ${m.text()} ${m.location().url}`))
})
const REFUSED_STYLE = /^console: (Refused to apply a stylesheet because its hash|Applying inline style violates)/
const inside = (i: number, w: Array<[number, number]>) => w.some(([from, to]) => i >= from && i < to)
test.afterEach(async ({ page, browserName }) => {
  const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []).catch(() => [])
  const web = browserName === 'webkit'
  const allowed = windows.filter((w) => web || w.always)
  const cspWindows = allowed.map((w) => w.csp)
  expect(
    csp.filter((v, i) => !/^script-src eval /.test(v) && !(v === 'style-src-elem inline ' && inside(i, cspWindows))),
    'CSP violations',
  ).toEqual([])
  const conWindows = allowed.map((w) => w.con)
  expect(
    problems.filter((p, i) => !(REFUSED_STYLE.test(p) && inside(i, conWindows))),
    'console errors and page errors',
  ).toEqual([])
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  expect(proxyFailures.splice(0)).toEqual([])
})

/** The drawn part of the canvas (where the frame is, inside its letterbox), in page pixels, worked out here and not by the app. */
const drawnRect = (page: Page) =>
  page.getByTestId('browser-canvas').evaluate((c) => {
    const el = c as HTMLCanvasElement
    const r = el.getBoundingClientRect()
    const scale = Math.min(r.width / el.width, r.height / el.height)
    const width = el.width * scale
    const height = el.height * scale
    return {
      box: { left: r.left, top: r.top, width: r.width, height: r.height },
      left: r.left + (r.width - width) / 2,
      top: r.top + (r.height - height) / 2,
      width,
      height,
      fw: el.width,
      fh: el.height,
    }
  })

test('the Browser panel: open it, see the live page, click, type, nav, back, tabs, close', async ({
  page,
  hasTouch,
}, info) => {
  const phone = hasTouch
  const cspCount = () => page.evaluate(() => (window as unknown as { __csp: string[] }).__csp.length)
  const shot = async (name: string) => {
    const csp0 = await cspCount()
    const con0 = problems.length
    const file = info.outputPath(`${name}.png`)
    await page.screenshot({ path: file })
    await page.evaluate(() => 0) // a barrier: the page's reports for the shot have all come in
    windows.push({ csp: [csp0, await cspCount()], con: [con0, problems.length], always: false })
    const extra = process.env.BROWSER_SHOTS_DIR
    if (extra) {
      mkdirSync(extra, { recursive: true })
      copyFileSync(file, join(extra, `${info.project.name}-${name}.png`))
    }
  }
  const tap = (x: number, y: number) => (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y))
  const full = page.viewportSize() as { width: number; height: number }

  // 1. the way in: the menu entry (the phone's menu, a computer's sidebar), then the panel
  await page.goto('/t/general')
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  if (phone) {
    const csp0 = await cspCount()
    const con0 = problems.length
    await openPhoneMenu(page)
    await page.getByTestId('menu-browser').click()
    await expect(page.getByTestId('phone-menu')).toBeHidden()
    await page.evaluate(() => 0)
    windows.push({ csp: [csp0, await cspCount()], con: [con0, problems.length], always: true })
    await expect(page).toHaveURL(/\/browser$/)
  } else {
    // a computer: the thread's pane column, beside the chat, opened from the pane toolbar like Library
    await expect(page.getByRole('link', { name: 'Browser' })).toHaveCount(0)
    const toolbarButton = page.getByRole('toolbar', { name: 'Panes' }).getByRole('button', { name: 'Browser' })
    await expect(toolbarButton).toHaveAttribute('aria-pressed', 'false')
    await toolbarButton.click() // (with the column open the cramped header moves the panes into the thread menu)
    await expect(
      page.getByRole('complementary', { name: 'Panes' }).getByRole('region', { name: 'Browser' }),
    ).toBeVisible()
    await expect(page).toHaveURL(/\/t\/general$/)
  }
  const panel = page.getByTestId('browser-panel')
  await expect(panel).toHaveAttribute('data-phase', 'watching')
  await expect(page.getByRole('heading', { name: 'Browser' })).toBeVisible() // the sheet's own, or the pane's title bar
  if (phone) await expect(page.getByRole('navigation', { name: 'Main' })).toBeHidden() // a full-screen sheet: no tab bar under it

  // 2. the live frame is drawn (the picture's own pixels, decoded from the JPEG under the real CSP), titled, and every frame is acked
  const canvas = page.getByTestId('browser-canvas')
  await expect.poll(() => canvas.evaluate((c) => (c as HTMLCanvasElement).width)).toBe(160)
  await expect
    .poll(() =>
      canvas.evaluate((c) => (c as HTMLCanvasElement).getContext('2d')?.getImageData(4, 4, 1, 1).data[0] ?? 0),
    )
    .toBeGreaterThan(200) // the bright bars at the top of the made-up page
  await expect(page.getByTestId('browser-status')).toHaveText('example.com')
  await expect(page.getByTestId('browser-address')).toHaveValue('https://example.com/')
  await expect
    .poll(async () => (await fake<Sent>(page, 'sent')).filter((f) => f.type === 'browser.ack').map((f) => f.upto))
    .toEqual([1, 2])
  await shot(phone ? 'phone-sheet' : 'desktop-panel')
  await expectAxeClean(page)

  // 3. a click lands on the right FRAME pixel through the letterbox; a click on a bar sends nothing
  const r = await drawnRect(page)
  const px = Math.round(r.left + r.width * 0.25)
  const py = Math.round(r.top + r.height * 0.75)
  await tap(px, py)
  // a mouse also sends buttonless moves (hover) before the click: the click is the first input that is not a move
  const notMoves = async () => (await inputs(page)).filter((i) => i.ev.type !== 'move')
  await expect.poll(async () => (await notMoves()).length).toBe(1)
  expect((await notMoves())[0]).toEqual({
    n: expect.any(Number),
    ev: {
      type: 'click',
      x: Math.floor(((px - r.left) / r.width) * r.fw),
      y: Math.floor(((py - r.top) / r.height) * r.fh),
      button: 'left',
      count: 1,
    },
  })
  const barX = r.width < r.box.width - 8 ? r.box.left + 2 : r.box.left + r.box.width / 2
  const barY = r.width < r.box.width - 8 ? r.box.top + r.box.height / 2 : r.box.top + 2
  expect(r.width < r.box.width - 8 || r.height < r.box.height - 8, 'the page has a letterbox bar to test').toBe(true)
  await tap(barX, barY)

  // 4. scrolling: a wheel on a computer, a one-finger drag on a phone (both are `wheel` in frame pixels)
  if (phone) {
    await page.getByTestId('browser-stage').evaluate(
      (el, at) => {
        const send = (type: string, y: number) =>
          el.dispatchEvent(
            new PointerEvent(type, {
              pointerType: 'touch',
              pointerId: 7,
              clientX: at.x,
              clientY: y,
              bubbles: true,
              cancelable: true,
            }),
          )
        send('pointerdown', at.y)
        send('pointermove', at.y - 40)
        send('pointermove', at.y - 80)
        send('pointerup', at.y - 80)
      },
      { x: px, y: py },
    )
  } else {
    await page.mouse.move(px, py)
    await page.mouse.wheel(0, 120)
  }
  await expect
    .poll(async () =>
      (await inputs(page)).filter((i) => i.ev.type === 'wheel').reduce((sum, i) => sum + (i.ev.dy ?? 0), 0),
    )
    .toBeGreaterThan(0)
  if (!phone) {
    // a drag: down, moves while held, up (and no click)
    await page.mouse.move(px, py)
    await page.mouse.down()
    await page.mouse.move(px + 30, py + 10, { steps: 3 })
    await page.mouse.up()
    await expect.poll(async () => (await inputs(page)).some((i) => i.ev.type === 'up')).toBe(true)
    const dragKinds = (await inputs(page)).map((i) => i.ev.type)
    const drag = dragKinds.slice(dragKinds.lastIndexOf('down'))
    expect(drag[0]).toBe('down')
    expect(drag.at(-1)).toBe('up')
    expect(drag.slice(1, -1).every((k) => k === 'move')).toBe(true)
    expect(drag).not.toContain('click')
  }
  const afterScroll = (await inputs(page)).length

  // 5. typing: hi, then Enter (a computer types into the focused page; a phone raises its keyboard with the button)
  if (phone) {
    await page.getByTestId('browser-type-button').tap()
    await expect(page.getByTestId('browser-type-input')).toBeFocused()
    await page.setViewportSize({ width: full.width, height: full.height - 300 }) // this page has no real keyboard: its room is taken away
    await expect(page.getByTestId('browser-hide-keyboard')).toBeVisible()
    await shot('phone-keyboard')
  } else await page.getByTestId('browser-stage').focus()
  await page.keyboard.type('hi')
  await page.keyboard.press('Enter')
  await expect
    .poll(async () =>
      (await inputs(page))
        .slice(afterScroll)
        .filter((i) => i.ev.type === 'text' || i.ev.type === 'key')
        .map((i) => (i.ev.type === 'text' ? i.ev.s : `${i.ev.key}:${i.ev.down}`))
        .join(','),
    )
    .toBe(phone ? 'h,i,Enter:true,Enter:false' : 'h:true,h:false,i:true,i:false,Enter:true,Enter:false')
  const all = await inputs(page)
  expect(all.map((i) => i.n)).toEqual(all.map((_, i) => i + 1)) // n is 1, 2, 3, ... with nothing skipped or repeated
  if (phone) {
    await page.getByTestId('browser-hide-keyboard').tap()
    await page.setViewportSize(full)
  }

  // 6. the address bar sends nav, and Back goes back
  const address = page.getByTestId('browser-address')
  await address.fill('example.org/docs')
  await address.press('Enter')
  await expect(address).toHaveValue('https://example.org/docs')
  await expect(page.getByTestId('browser-status')).toHaveText('example.org')
  await page.getByTestId('browser-back').click()
  await expect(address).toHaveValue('https://example.com/')

  // 7. tabs: new, select, close
  await page.getByTestId('browser-tab-new').click()
  await expect(page.getByTestId('browser-tab')).toHaveCount(2)
  await expect(page.getByTestId('browser-tab').nth(1)).toHaveAttribute('aria-current', 'true')
  await page.getByTestId('browser-tab').nth(0).click()
  await expect(page.getByTestId('browser-tab').nth(0)).toHaveAttribute('aria-current', 'true')
  await page.getByTestId('browser-tab-close').nth(1).click()
  await expect(page.getByTestId('browser-tab')).toHaveCount(1)
  const kinds = (await inputs(page)).map((i) => i.ev.type)
  expect(kinds).toContain('nav')
  expect(kinds).toContain('back')
  expect(kinds.filter((k) => k === 'tab')).toHaveLength(3)

  // 8. nothing is kept: no storage holds a frame or what was typed
  const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))
  expect(stored).not.toContain('jpeg')
  expect(stored).not.toContain('"hi"')

  // 9. Close ends the view and tells the Mac; the panel offers to open it again
  if (phone) {
    await page.getByTestId('browser-close').click()
    await expect(page.getByTestId('browser-open')).toHaveText('Open the browser')
    await page.getByTestId('browser-open').click()
  } else {
    // the pane's own Close ends the view and removes the pane; the toolbar opens it again as a new view
    await page.getByRole('button', { name: 'Close Browser' }).click()
    await expect(panel).toHaveCount(0)
    await expect
      .poll(async () => (await fake<Sent>(page, 'sent')).filter((f) => f.type === 'browser.close').length)
      .toBe(1)
    await page.getByRole('toolbar', { name: 'Panes' }).getByRole('button', { name: 'Browser' }).click()
  }
  if (phone) expect((await fake<Sent>(page, 'sent')).filter((f) => f.type === 'browser.close')).toHaveLength(1)
  await expect(panel).toHaveAttribute('data-phase', 'watching')
  expect((await fake<Sent>(page, 'sent')).filter((f) => f.type === 'browser.open')).toHaveLength(2)
  await page.waitForLoadState('networkidle')
})

test('the Mac says it ended the view: the words, and a new view to open again', async ({ page }) => {
  await page.goto('/browser') // the phone's full-screen view, a route on any screen
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  await expect(page.getByTestId('browser-panel')).toHaveAttribute('data-phase', 'watching')
  await page.evaluate(() =>
    (window as unknown as { __talos: { fakeBrowser: { end(w: string): void } } }).__talos.fakeBrowser.end('gone'),
  )
  await expect(page.getByTestId('browser-state-words')).toHaveText('Your Mac is offline.')
  await expectAxeClean(page)
  await expect(page.getByTestId('browser-open')).toHaveText('Open again')
  await page.waitForLoadState('networkidle')
})

// A computer's keyboard (not run on the touch projects): a key the page takes does not also run a Talos shortcut, and a Shift that went
// down is let go when Shift+Escape gives the keyboard back. Written for the desktop project; the touch projects skip it.
test('the keyboard: Cmd+K goes to the page only, and Shift+Escape lets go of Shift', async ({ page, hasTouch }) => {
  test.skip(hasTouch, 'a phone types through its own hidden input')
  await page.goto('/browser')
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  await expect(page.getByTestId('browser-panel')).toHaveAttribute('data-phase', 'watching')
  const stage = page.getByTestId('browser-stage')
  await stage.focus()
  const keys = async () => (await inputs(page)).map((i) => i.ev).filter((e) => e.type === 'key')

  await page.keyboard.press('ControlOrMeta+k')
  await expect.poll(async () => (await keys()).map((e) => `${e.key}:${e.down}`).join(',')).toContain('k:true,k:false')
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0)

  const before = (await keys()).length
  await page.keyboard.down('Shift')
  await page.keyboard.press('Escape')
  await expect(stage).not.toBeFocused()
  await expect
    .poll(async () =>
      (await keys())
        .slice(before)
        .filter((e) => e.key === 'Shift')
        .map((e) => `${e.down}:${(e.mods ?? []).join('+')}`),
    )
    .toEqual(['true:shift', 'false:'])
  await page.keyboard.up('Shift')
  expect((await keys()).slice(before).filter((e) => e.key === 'Shift')).toHaveLength(2)
  await page.waitForLoadState('networkidle')
})
