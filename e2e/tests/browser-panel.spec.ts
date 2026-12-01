// The Browser panel end to end, with nothing stood in for on the path: the built web app on a computer's and on a phone's screen,
// the built relay, the real bridge, and a real Chrome for Testing it runs in a throw-away profile on a port Chrome picks. The
// owner's clicks and keys go in through the panel; what they did is read straight from that Chrome over its DevTools port.
// Skipped, with the reason, where Chrome for Testing is not installed (TALOS_TEST_CHROME names another binary).
//
// The data: page test always runs. The test on a real sign-in page runs only with TALOS_E2E_REAL_SITES=1 (never in CI): it types
// into the first box and never sends the form. BROWSER_SHOTS_DIR keeps screenshots.
import { existsSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type BrowserContext, devices, type Page, type TestInfo } from '@playwright/test'
import { BROWSER_VIEW_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Cdp, connectCdp } from '../../apps/bridge/src/browser/cdp.ts'
import { findChromeForTesting } from '../../apps/bridge/src/browser/find-chrome.ts'
import { enrollDevice, expect, openThread, receivedFrames, recordWire, test, waitUntil } from '../harness/fixtures.ts'
import type { Stack } from '../harness/stack.ts'

const binary = process.env.TALOS_TEST_CHROME ?? findChromeForTesting(homedir())
const REAL_SITES = process.env.TALOS_E2E_REAL_SITES === '1'
const LOGIN_URL = 'https://x.com/i/flow/login'
const TYPED = 'talos-panel-test'
const SENTENCE = 'drag across these words to select them'
const PAGE = `<!doctype html><title>talos panel test</title><body style="margin:0;background:#fff;font:28px monospace">
<div style="position:absolute;left:40px;top:40px;width:200px;height:120px;background:#c00"></div>
<input aria-label="Email or username" style="position:absolute;left:320px;top:200px;width:600px;height:60px;font:28px monospace">
<p id=p style="position:absolute;left:120px;top:340px;margin:0;white-space:nowrap">${SENTENCE}</p>
<div style="height:3000px"></div>`
const DATA_URL = `data:text/html,${encodeURIComponent(PAGE)}`

type Box = { x: number; y: number; w: number; h: number }

/** The bridge's Chrome, read and (for a data: address, which the panel will not open) steered the way the agent's tools are. */
class Browser {
  private constructor(
    private readonly cdp: Cdp,
    readonly pid: number,
    private readonly profile: string,
  ) {}

  static async of(stack: Stack): Promise<Browser> {
    const profile = join(stack.home, 'browser', 'profile')
    const portFile = join(profile, 'DevToolsActivePort')
    await waitUntil(
      () => existsSync(portFile) && readFileSync(portFile, 'utf8').includes('/devtools/'),
      'Chrome',
      30_000,
    )
    const [port, path] = readFileSync(portFile, 'utf8').split('\n')
    const pid = Number(/-(\d+)$/.exec(readlinkSync(join(profile, 'SingletonLock')))?.[1])
    return new Browser(await connectCdp(`ws://127.0.0.1:${port}${path}`), pid, profile)
  }

  /** A command on the first page that is a web page or blank (the one the panel shows: these tests have one tab). */
  private async onPage<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const { targetInfos } = await this.cdp.send<{ targetInfos: Array<{ targetId: string; type: string }> }>(
      'Target.getTargets',
    )
    const page = targetInfos.find((x) => x.type === 'page')
    if (!page) throw new Error('the browser has no page')
    const { sessionId } = await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true,
    })
    try {
      return await this.cdp.send<T>(method, params, sessionId)
    } finally {
      await this.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {})
    }
  }

  async evaluate<T>(expression: string): Promise<T> {
    const r = await this.onPage<{ result: { value: T } }>('Runtime.evaluate', { expression, returnByValue: true })
    return r.result.value
  }
  navigate(url: string): Promise<unknown> {
    return this.onPage('Page.navigate', { url })
  }
  async viewport(): Promise<{ w: number; h: number }> {
    const r = await this.onPage<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>(
      'Page.getLayoutMetrics',
    )
    return { w: r.cssVisualViewport.clientWidth, h: r.cssVisualViewport.clientHeight }
  }
  async png(): Promise<Buffer> {
    const r = await this.onPage<{ data: string }>('Page.captureScreenshot', { format: 'png' })
    return Buffer.from(r.data, 'base64')
  }

  /** The first input on the page that has a box inside the window (CSS pixels, from DOM.getBoxModel), or null. */
  async firstInput(): Promise<Box | null> {
    const view = await this.viewport()
    const { targetInfos } = await this.cdp.send<{ targetInfos: Array<{ targetId: string; type: string }> }>(
      'Target.getTargets',
    )
    const page = targetInfos.find((x) => x.type === 'page')
    if (!page) return null
    // one session for the whole reading: node ids belong to it
    const { sessionId } = await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId: page.targetId,
      flatten: true,
    })
    try {
      const doc = await this.cdp.send<{ root: { nodeId: number } }>('DOM.getDocument', {}, sessionId)
      const { nodeIds } = await this.cdp.send<{ nodeIds: number[] }>(
        'DOM.querySelectorAll',
        { nodeId: doc.root.nodeId, selector: 'input:not([type=hidden])' },
        sessionId,
      )
      for (const nodeId of nodeIds) {
        const box = await this.cdp
          .send<{ model: { content: number[] } }>('DOM.getBoxModel', { nodeId }, sessionId)
          .catch(() => null) // an input that is not drawn has no box
        if (!box) continue
        const [x1, y1, , , x3, y3] = box.model.content as [number, number, number, number, number, number]
        const found = { x: x1, y: y1, w: x3 - x1, h: y3 - y1 }
        if (found.w > 20 && found.h > 5 && x1 >= 0 && y1 >= 0 && x3 <= view.w && y3 <= view.h) return found
      }
      return null
    } catch {
      return null // the page changed while it was being read
    } finally {
      await this.cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {})
    }
  }

  /** The value of the first input with a box. */
  inputValue(): Promise<string | null> {
    return this.evaluate(
      "[...document.querySelectorAll('input:not([type=hidden])')].find(i => i.getBoundingClientRect().width > 20)?.value ?? null",
    )
  }

  /** Whether this test's Chrome (this pid, on this test's profile) is still running. */
  private running(): boolean {
    try {
      process.kill(this.pid, 0)
      return true
    } catch {
      return false
    }
  }

  /** The bridge asks its Chrome to close; it must be gone before the test's folder is removed. */
  async end(stack: Stack): Promise<void> {
    this.cdp.close()
    await stack.stopBridge().catch(() => {})
    try {
      await waitUntil(() => !this.running(), `Chrome ${this.pid} on ${this.profile} to end`)
    } catch (e) {
      process.kill(this.pid, 'SIGKILL') // the one process this test's bridge started, by its number
      throw e
    }
  }
}

/** Signed in, with the bridge running its browser and the relay told so. */
async function start(stack: Stack, page: Page, context: BrowserContext, phone: boolean): Promise<Browser> {
  recordWire(page)
  // on an iPhone Talos is set up from the Home Screen app, which says so
  if (phone) await context.addInitScript(() => Object.defineProperty(navigator, 'standalone', { get: () => true }))
  await stack.startBridge({ env: { TALOS_APP_BROWSER_CHROME: binary as string } })
  const browser = await Browser.of(stack)
  try {
    // the bridge dials again to list the feature once Chrome answers: pairing waits for that
    await waitUntil(() => {
      const hub = stack.relay.services.bus as unknown as { bridgeFeatures: Set<string>; bridgeOnline(): boolean }
      return hub.bridgeOnline() && hub.bridgeFeatures.has(BROWSER_VIEW_FEATURE)
    }, 'the Mac to list its browser')
    await enrollDevice(stack, page, context)
  } catch (e) {
    await browser.end(stack)
    throw e
  }
  return browser
}

/** Opens the panel the way the owner does, and waits for the first live picture. */
async function openPanel(page: Page, phone: boolean) {
  if (phone) {
    // home, the thread list, a thread, then its menu
    await page
      .getByRole('navigation', { name: 'Main' })
      .getByRole('link', { name: /Threads/ })
      .click()
    await page
      .getByRole('link', { name: /^General/ })
      .first()
      .click()
    await page.getByRole('button', { name: /^Open menu/ }).click()
    await page.getByTestId('menu-browser').click()
    await expect(page).toHaveURL(/\/browser$/)
  } else {
    await openThread(page, 'General')
    await page.getByRole('toolbar', { name: 'Panes' }).getByRole('button', { name: 'Browser' }).click()
  }
  await expect(page.getByTestId('browser-panel')).toHaveAttribute('data-phase', 'watching', { timeout: t(30_000) })
  await expect.poll(() => received(page), { timeout: t(30_000) }).toBeGreaterThan(0)
}
const received = (page: Page) => receivedFrames(page, 'browser.frame').length

/** Where a point of the browser's page (CSS pixels) is on the owner's screen: through the picture drawn "contain" in its box. */
async function onScreen(page: Page, browser: Browser, x: number, y: number) {
  const view = await browser.viewport()
  const r = await page.getByTestId('browser-canvas').evaluate((c) => {
    const el = c as HTMLCanvasElement
    const box = el.getBoundingClientRect()
    const scale = Math.min(box.width / el.width, box.height / el.height)
    const width = el.width * scale
    const height = el.height * scale
    return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height }
  })
  return { x: r.left + (x / view.w) * r.width, y: r.top + (y / view.h) * r.height }
}

/** The colour the canvas shows at a point of the browser's page. */
async function pictureAt(page: Page, browser: Browser, x: number, y: number): Promise<number[]> {
  const view = await browser.viewport()
  return page.getByTestId('browser-canvas').evaluate(
    (c, at) => {
      const el = c as HTMLCanvasElement
      const px = el.getContext('2d')?.getImageData(Math.floor(at.x * el.width), Math.floor(at.y * el.height), 1, 1).data
      return px ? [px[0] as number, px[1] as number, px[2] as number] : []
    },
    { x: x / view.w, y: y / view.h },
  )
}

/** Clicks the page's box through the panel and types into it: the page's own keys on a computer, the hidden input on a phone. */
async function clickAndType(page: Page, browser: Browser, box: Box, phone: boolean) {
  const at = await onScreen(page, browser, box.x + box.w / 2, box.y + box.h / 2)
  if (phone) await page.touchscreen.tap(at.x, at.y)
  else await page.mouse.click(at.x, at.y)
  // the click has to have reached the Mac's page before typing means anything
  await expect.poll(() => browser.evaluate('document.activeElement?.tagName'), { timeout: t(20_000) }).toBe('INPUT')
  if (phone) {
    await page.getByTestId('browser-type-button').tap()
    await expect(page.getByTestId('browser-type-input')).toBeFocused()
  } else await expect(page.getByTestId('browser-stage')).toBeFocused()
  await page.keyboard.type(TYPED, { delay: 30 })
  await expect.poll(() => browser.inputValue(), { timeout: t(20_000) }).toBe(TYPED)
}

async function shot(page: Page, info: TestInfo, name: string, chrome?: Browser) {
  const dir = process.env.BROWSER_SHOTS_DIR
  const file = `${info.titlePath.at(-2)?.replaceAll(' ', '-')}-${name}.png`
  const panel = await page.screenshot()
  await info.attach(file, { body: panel, contentType: 'image/png' })
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, file), panel)
  if (chrome) writeFileSync(join(dir, file.replace(/\.png$/, '-mac-chrome.png')), await chrome.png())
}

const { defaultBrowserType: _webkit, ...iPhone } = devices['iPhone 15']
const screens = [
  { name: 'desktop', phone: false, use: { viewport: { width: 1440, height: 900 } } },
  // an iPhone's screen, touch and name, on Chromium (the passkey stand-in the sign-in needs is Chromium's)
  { name: 'iphone', phone: true, use: iPhone },
]

// skip: needs Chrome for Testing installed on this computer
test.skip(!binary || !existsSync(binary), 'Chrome for Testing is not installed on this computer')
test.setTimeout(t(150_000))

for (const screen of screens) {
  test.describe(`browser panel ${screen.name}`, () => {
    test.use(screen.use)

    test('a page on the Mac is watched live, clicked, typed into and dragged over from the panel', async ({
      stack,
      page,
      context,
    }, info) => {
      const browser = await start(stack, page, context, screen.phone)
      try {
        await openPanel(page, screen.phone)
        await browser.navigate(DATA_URL) // as the agent would: it appears in the panel
        await expect.poll(() => browser.evaluate('document.title'), { timeout: t(20_000) }).toBe('talos panel test')
        // the live picture: the red block is red on the owner's screen
        await expect
          .poll(
            async () => {
              const [r = 0, g = 255, b = 255] = await pictureAt(page, browser, 140, 100)
              return r > 150 && g < 80 && b < 80
            },
            { timeout: t(20_000) },
          )
          .toBe(true)
        const box = await browser.firstInput()
        if (!box) throw new Error('the test page has no box')
        await clickAndType(page, browser, box, screen.phone)
        await shot(page, info, 'data-typed', browser)
        if (screen.phone) {
          await page.getByTestId('browser-hide-keyboard').tap()
          // one finger dragged up scrolls the page (a phone has no drag-select)
          const from = await onScreen(page, browser, 640, 600)
          const touch = await context.newCDPSession(page)
          const finger = (type: string, y: number) =>
            touch.send('Input.dispatchTouchEvent', {
              type: type as 'touchStart',
              touchPoints: type === 'touchEnd' ? [] : [{ x: from.x, y }],
            })
          await finger('touchStart', from.y)
          for (let i = 1; i <= 6; i++) await finger('touchMove', from.y - i * 10)
          await finger('touchEnd', 0)
          await expect.poll(() => browser.evaluate('scrollY > 0'), { timeout: t(20_000) }).toBe(true)
        } else {
          const r = await browser.evaluate<Box>(
            '(({x, y, width, height}) => ({x, y, w: width, h: height}))(p.getBoundingClientRect())',
          )
          // a few pixels inside each end: the picture is smaller than the page, so a point lands within a pixel or three
          const from = await onScreen(page, browser, r.x + 6, r.y + r.h / 2)
          const to = await onScreen(page, browser, r.x + r.w - 6, r.y + r.h / 2)
          await page.mouse.move(from.x, from.y)
          await page.mouse.down()
          await page.mouse.move(to.x, to.y, { steps: 8 })
          await page.mouse.up()
          await expect
            .poll(() => browser.evaluate('String(getSelection())'), { timeout: t(20_000) })
            .toContain(SENTENCE.slice(2, -2))
          // and the picture on the owner's screen catches up with it: the far end of the line turns the selection's blue
          await expect
            .poll(
              async () => {
                const [red = 255, , blue = 0] = await pictureAt(page, browser, r.x + r.w - 40, r.y + 3)
                return blue - red > 30
              },
              { timeout: t(20_000) },
            )
            .toBe(true)
          await shot(page, info, 'data-selected', browser)
        }
        // pictures kept coming through the relay's credit window, and the view is still open
        expect(received(page)).toBeGreaterThan(3)
        await expect(page.getByTestId('browser-panel')).toHaveAttribute('data-phase', 'watching')
      } finally {
        await browser.end(stack)
      }
    })

    test("a real site's sign-in box is typed into from the panel, and nothing is sent", async ({
      stack,
      page,
      context,
    }, info) => {
      // skip: reaches a real site, so only by hand
      test.skip(!REAL_SITES, 'set TALOS_E2E_REAL_SITES=1 to reach a real site')
      const unreachable = await fetch(LOGIN_URL, { signal: AbortSignal.timeout(t(20_000)) }).then(
        () => null,
        (e: Error) => `${e.name}: ${(e.cause as Error | undefined)?.message ?? e.message}`,
      )
      // skip: the site cannot be reached from this computer
      test.skip(unreachable !== null, `${LOGIN_URL} is unreachable from this computer (${unreachable})`)
      const browser = await start(stack, page, context, screen.phone)
      try {
        await openPanel(page, screen.phone)
        const address = page.getByTestId('browser-address')
        await address.fill(LOGIN_URL)
        await address.press('Enter')
        await expect.poll(() => browser.evaluate('location.href'), { timeout: t(30_000) }).not.toBe('about:blank')
        const href = await browser.evaluate<string>('location.href')
        // skip: Chrome's own error page, so the site did not load
        test.skip(href.startsWith('chrome-error:'), `${LOGIN_URL} did not load in the browser`)
        // the box, once it has stopped moving (the dialog slides in)
        let box: Box | null = null
        let last = ''
        try {
          await expect
            .poll(
              async () => {
                box = await browser.firstInput()
                const now = JSON.stringify(box)
                const still = box !== null && now === last
                last = now
                return still
              },
              { timeout: t(60_000), intervals: [1000] },
            )
            .toBe(true)
        } catch (e) {
          await shot(page, info, 'xcom-no-box', browser)
          throw e
        }
        const found = box as unknown as Box
        const before = received(page)
        await shot(page, info, 'xcom-loaded', browser)
        const urlBefore = await browser.evaluate<string>('location.href')
        await clickAndType(page, browser, found, screen.phone)
        await expect.poll(() => received(page), { timeout: t(20_000) }).toBeGreaterThan(before)
        // typed, and not sent: Enter was never pressed, the page is where it was and the box still holds the words
        expect(await browser.evaluate('location.href')).toBe(urlBefore)
        expect(await browser.inputValue()).toBe(TYPED)
        await expect(address).toHaveValue(/x\.com/)
        await shot(page, info, 'xcom-typed', browser)
      } finally {
        await browser.end(stack)
      }
    })
  })
}
