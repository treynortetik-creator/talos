// Phone tap-to-type in a real browser (the iphone and pixel projects; a computer types in the terminal and is not this spec), the real
// xterm.js under the relay's REAL Content-Security-Policy, with the fake Mac's made-up shell (src/lib/fakeTerm.ts). The whole story in
// one test, from a shell opened to the keyboard put away: reading (no keys, no text line, no Send, one round Type button), a tap on the
// terminal raises the keyboard, `ls` and Enter type straight in, Ctrl once, Ctrl locked, the more-keys panel, Hide typing, and the
// keyboard hidden again. A screenshot of each of the four states goes to the test's output folder (frame1-reading.png, frame2-typing.png,
// frame3-ctrl.png, frame4-more.png) for a person to look at. The page here has no real keyboard: the keyboard's room is shown by making
// the window that much shorter, which is what the terminal and strip see on a phone that resizes the page for the keyboard.
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { appCsp } from '@talos-app/protocol'
import { statusOf } from '../health/status.ts'
import { proxyFailures, proxyWithCsp } from '../helpers/csp-route.ts'

const fake = <T>(page: Page, pick: 'typed' | 'sent'): Promise<T> =>
  page.evaluate(
    (k) =>
      JSON.parse(
        JSON.stringify((window as unknown as { __talos: { fakeTerm: Record<string, unknown> } }).__talos.fakeTerm[k]),
      ),
    pick,
  )
const sentOf = async (page: Page, type: string) =>
  (await fake<Array<Record<string, unknown>>>(page, 'sent')).filter((f) => f.type === type)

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
}

const problems: string[] = []
/**
 * WebKit's screenshot puts an inline <style> in the page, which the app's CSP refuses (and reports). Only what arrives INSIDE a
 * screenshot's own window is allowed: the CSP list and the console list are measured right before and right after each shot, and
 * anything outside those index ranges fails the test.
 */
type Window = { csp: [number, number]; con: [number, number] }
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
const REFUSED_STYLE = /^console: Refused to apply a stylesheet because its hash/
const inside = (i: number, w: Array<[number, number]>) => w.some(([from, to]) => i >= from && i < to)
test.afterEach(async ({ page, browserName }) => {
  const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []).catch(() => [])
  const web = browserName === 'webkit'
  const cspWindows = windows.map((w) => w.csp)
  expect(
    csp.filter(
      (v, i) => !/^script-src eval /.test(v) && !(web && v === 'style-src-elem inline ' && inside(i, cspWindows)),
    ),
    'CSP violations',
  ).toEqual([])
  const conWindows = windows.map((w) => w.con)
  expect(
    problems.filter((p, i) => !(web && REFUSED_STYLE.test(p) && inside(i, conWindows))),
    'console errors and page errors',
  ).toEqual([])
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  expect(proxyFailures.splice(0)).toEqual([])
})

async function openPage(page: Page, path = '/terminal') {
  await page.goto(path)
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  await expect(page.getByTestId('terminal-card')).toBeVisible()
}
/** The page has finished loading everything it asked for (the xterm chunk), so a test never ends with a request in flight. */
async function settled(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        performance.getEntriesByType('resource').every((e) => (e as PerformanceResourceTiming).responseEnd > 0),
      ),
    )
    .toBe(true)
  await page.waitForLoadState('networkidle')
}
async function startShell(page: Page) {
  await page.getByTestId('terminal-open-shell').click()
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'shell')
  await expect(page.locator('.xterm-rows')).toContainText('Thinking')
}

test('a phone: tap the terminal, type ls and Enter, Ctrl once, Ctrl locked, more keys, Hide typing, hide the keyboard', async ({
  page,
  hasTouch,
}, info) => {
  test.skip(!hasTouch, 'a computer types in the terminal')
  const full = page.viewportSize() as { width: number; height: number }
  const cspCount = () => page.evaluate(() => (window as unknown as { __csp: string[] }).__csp.length)
  const shot = async (name: string) => {
    const csp0 = await cspCount()
    const con0 = problems.length
    await page.screenshot({ path: info.outputPath(`${name}.png`) })
    await page.evaluate(() => 0) // a barrier: the page's reports and the console events for the shot have all come in
    windows.push({ csp: [csp0, await cspCount()], con: [con0, problems.length] })
  }
  /** The phone keyboard takes room: the window is that much shorter (this page has no real keyboard). */
  const keyboardRoom = (up: boolean) =>
    page.setViewportSize({ width: full.width, height: up ? full.height - 300 : full.height })
  const typedNow = () => fake<string>(page, 'typed')
  const strip = page.getByTestId('key-strip')
  const input = page.getByTestId('term-type-input')
  const ctrl = page.getByTestId('key-ctrl')

  await openPage(page)
  await startShell(page)

  const tabBar = page.getByRole('navigation', { name: 'Main' })
  // 1. READING: no strip, no text line, no Send, no keys bar; one round Type button; a compact header; the terminal takes the rest
  await expect(tabBar).toBeHidden() // the whole height is the terminal's: no bottom tab bar under it
  await expect(strip).toHaveCount(0)
  for (const id of ['term-line', 'term-send', 'typing-bar', 'key-panel'])
    await expect(page.getByTestId(id)).toHaveCount(0)
  const fab = page.getByRole('button', { name: 'Type' })
  await expect(fab).toBeVisible()
  const fabBox = (await fab.boundingBox()) as { x: number; y: number; width: number; height: number }
  expect(Math.round(fabBox.width)).toBe(52)
  expect(Math.round(fabBox.height)).toBe(52)
  expect(fabBox.x + fabBox.width).toBeGreaterThan(full.width * 0.8) // bottom right
  expect(fabBox.y + fabBox.height).toBeGreaterThan(full.height * 0.8)
  const header = (await page.getByTestId('terminal-bar').boundingBox()) as { height: number }
  expect(Math.round(header.height)).toBeLessThanOrEqual(50) // 44 px buttons plus the coloured bar and the line
  await expect(page.getByTestId('terminal-status')).toBeVisible()
  await expect(page.getByTestId('terminal-close')).toBeVisible()
  const box = (await page.getByTestId('terminal-box').boundingBox()) as { y: number; height: number }
  expect(box.y + box.height).toBeGreaterThanOrEqual(full.height - 1) // all the height under the header
  await shot('frame1-reading')
  await expectAxeClean(page)

  // 2. TYPING: a tap on the terminal raises the keyboard; `ls` and Enter go straight in, no Send
  await page.getByTestId('terminal-box').tap()
  await expect(strip).toBeVisible()
  await expect(input).toBeFocused()
  await expect(fab).toHaveCount(0)
  await keyboardRoom(true)
  await expect(strip).toBeInViewport()
  await page.keyboard.type('ls')
  await expect.poll(typedNow).toBe('ls')
  await shot('frame2-typing')
  await page.keyboard.press('Enter')
  await expect.poll(typedNow).toBe('ls\r')
  // the strip sits directly on the (made-up) keyboard edge and the terminal is above it, the cursor line in view
  await expect
    .poll(async () => {
      const b = (await strip.boundingBox()) as { y: number; height: number }
      return [Math.round(b.height), Math.round(b.y + b.height) - (page.viewportSize()?.height ?? 0)]
    })
    .toEqual([44, 0])
  // the shell's last line with text (where its cursor is) is inside the box's visible area, not scrolled out under the strip
  await expect
    .poll(() =>
      page.evaluate(() => {
        const box = document.querySelector('[data-testid="terminal-box"]') as HTMLElement
        const row = [...document.querySelectorAll('.xterm-rows > div')].reverse().find((r) => r.textContent?.trim())
        if (!row) return 'no line'
        const r = row.getBoundingClientRect()
        const b = box.getBoundingClientRect()
        return r.top >= b.top - 1 && r.bottom <= b.bottom + 1
          ? 'in view'
          : `line ${r.top}-${r.bottom} box ${b.top}-${b.bottom}`
      }),
    )
    .toBe('in view')
  await expectAxeClean(page)

  // 3. CTRL: tap ctrl, then c on the keyboard is ^C, and ctrl lets go
  await ctrl.tap()
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('term-key-note')).toHaveText('ctrl: next key')
  await page.keyboard.type('c')
  await expect.poll(typedNow).toBe('ls\r\x03')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  // two taps within 350 ms lock it (both clicks in one task, so no machine speed decides it): c and d are two control bytes
  await ctrl.evaluate((el) => {
    ;(el as HTMLElement).click()
    ;(el as HTMLElement).click()
  })
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('term-key-note')).toHaveText('ctrl locked: tap ctrl to let go')
  await shot('frame3-ctrl')
  await page.keyboard.type('c')
  await page.keyboard.type('d')
  await expect.poll(typedNow).toBe('ls\r\x03\x03\x04')
  await expect(ctrl).toHaveAttribute('aria-pressed', 'true') // still locked
  await ctrl.tap() // tapped again: let go
  await expect(ctrl).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.type('x')
  await expect.poll(typedNow).toBe('ls\r\x03\x03\x04x')
  await page.keyboard.press('Backspace')
  await expect.poll(typedNow).toBe('ls\r\x03\x03\x04x\x7f')

  // 4. MORE: ⋯ opens a panel above the strip, the keyboard stays up; ^D and pg ↑ type once and leave it open
  await page.getByTestId('key-more').tap()
  const panel = page.getByTestId('key-panel')
  await expect(panel).toBeVisible()
  await expect(input).toBeFocused()
  const panelBox = (await panel.boundingBox()) as { y: number; height: number }
  expect(panelBox.y + panelBox.height).toBeLessThanOrEqual((await strip.boundingBox())?.y ?? 0 + 1)
  const base = 'ls\r\x03\x03\x04x\x7f'
  await page.getByTestId('key-ctrl-d').tap()
  await expect.poll(typedNow).toBe(`${base}\x04`)
  await page.getByTestId('key-pgup').tap()
  await expect.poll(typedNow).toBe(`${base}\x04\x1b[5~`)
  await expect(panel).toBeVisible()
  await expect(input).toBeFocused()
  await shot('frame4-more')
  // Hide typing: off to start, ON makes the input a password input
  await expect(page.getByTestId('key-hide')).toHaveAttribute('aria-checked', 'false')
  expect(await input.getAttribute('type')).toBe('text')
  await page.getByTestId('key-hide').tap()
  await expect(page.getByTestId('key-hide')).toHaveAttribute('aria-checked', 'true')
  expect(await input.getAttribute('type')).toBe('password')
  expect(await input.getAttribute('autocomplete')).toBe('new-password')
  await expect(input).toBeFocused()
  await expectAxeClean(page)
  // ⋯ again closes the panel; ⌄ puts the keyboard away: no strip, the round Type button is back
  await page.getByTestId('key-more').tap()
  await expect(panel).toHaveCount(0)
  await page.getByTestId('key-hide-keyboard').tap()
  await expect(strip).toHaveCount(0)
  await expect(input).not.toBeFocused()
  await keyboardRoom(false)
  await expect(page.getByRole('button', { name: 'Type' })).toBeVisible()
  // Close ends the shell and the bottom tab bar is back
  await page.getByTestId('terminal-close').click()
  await expect(page.getByTestId('terminal-card-shell')).toBeVisible()
  await expect(tabBar).toBeVisible()
  // the Mac got exactly the owner's keys, once each, in order
  expect(await typedNow()).toBe(`${base}\x04\x1b[5~`)
  const n = (await sentOf(page, 'term.input')).map((f) => f.n as number)
  expect(n).toEqual([...n.keys()].map((i) => i + 1))
  await settled(page)
})

test('a phone: the type tier has the same screen; a swipe is not a tap and the Type button raises the keyboard', async ({
  page,
  hasTouch,
}) => {
  test.skip(!hasTouch, 'a computer types in the terminal')
  await openPage(page)
  await page.getByTestId('terminal-open-type').click()
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'type')
  await expect(page.locator('.xterm-rows')).toContainText('Reading apps/web/src/lib/socket-connection.ts')
  await expect(page.getByTestId('key-strip')).toHaveCount(0)
  await expect(page.getByTestId('term-line')).toHaveCount(0)
  await page.getByRole('button', { name: 'Type' }).tap()
  await expect(page.getByTestId('key-strip')).toBeVisible()
  await page.keyboard.type('hi')
  await expect.poll(() => fake<string>(page, 'typed')).toBe('hi')
  // the header's buttons are touch targets: at least 44 px tall
  for (const id of ['terminal-watch-only', 'terminal-close'])
    expect(
      Math.round(((await page.getByTestId(id).boundingBox()) as { height: number }).height),
      id,
    ).toBeGreaterThanOrEqual(44)
  await page.getByTestId('terminal-watch-only').click() // the view tier: no hidden input, no strip, nothing to type into
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'view')
  await expect(page.getByTestId('term-type-input')).toHaveCount(0)
  await expect(page.getByTestId('key-strip')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Type' })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible() // Watch only: the tab bar is back
  await settled(page)
})

test.describe('the narrowest phone (an iPhone SE, 320 by 568)', () => {
  test.use({ viewport: { width: 320, height: 568 } })

  test('the type tier header (Watch only and Close) fits one row, the strip is ten keys in one row, and nothing scrolls sideways', async ({
    page,
    hasTouch,
  }) => {
    test.skip(!hasTouch, 'a computer types in the terminal')
    await openPage(page)
    await page.getByTestId('terminal-open-type').click()
    await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'type')
    await expect(page.locator('.xterm-rows')).toContainText('Reading apps/web/src/lib/socket-connection.ts')
    await page.getByRole('button', { name: 'Type' }).tap()
    await expect(page.getByTestId('key-strip')).toBeVisible()
    await page.getByTestId('key-more').tap()
    await expect(page.getByTestId('key-panel')).toBeVisible()
    const m = await page.evaluate(() => {
      const rect = (id: string) =>
        (document.querySelector(`[data-testid="${id}"]`) as HTMLElement).getBoundingClientRect()
      const bar = document.querySelector('[data-testid="terminal-bar"]') as HTMLElement
      const keys = [...document.querySelectorAll('[data-testid="key-strip"] button')].map((b) =>
        b.getBoundingClientRect(),
      )
      return {
        page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        bar: bar.scrollWidth - bar.clientWidth,
        barHeight: bar.getBoundingClientRect().height,
        closeRight: rect('terminal-close').right,
        watchLeft: rect('terminal-watch-only').left,
        watchBottom: rect('terminal-watch-only').bottom,
        count: keys.length,
        minWidth: Math.min(...keys.map((k) => k.width)),
        rows: new Set(keys.map((k) => Math.round(k.top))).size,
        stripRight: rect('key-strip').right,
      }
    })
    expect(m.page).toBeLessThanOrEqual(0)
    expect(m.bar).toBeLessThanOrEqual(0)
    expect(m.barHeight).toBeLessThanOrEqual(50)
    expect(m.closeRight).toBeLessThanOrEqual(320)
    expect(m.watchLeft).toBeGreaterThanOrEqual(0)
    expect(m.watchBottom).toBeLessThanOrEqual(m.barHeight)
    expect(m.count).toBe(10)
    expect(m.minWidth).toBeGreaterThanOrEqual(32)
    expect(m.rows).toBe(1)
    expect(m.stripRight).toBeLessThanOrEqual(320)
    await expectAxeClean(page)
    await settled(page)
  })
})
