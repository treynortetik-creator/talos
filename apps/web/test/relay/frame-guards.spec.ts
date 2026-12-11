// Hostile pages in the real production bundle, against the testkit relay, on loopback only. The attack: a page keeps
// pulling keyboard focus into its own input on a timer, so what the owner types into the composer goes to the page.
// Chromium lets a sandboxed frame do that without a tap; WebKit (iPhone, Mac shell) does not. The guard: a focus guard on
// every sandboxed frame hands focus back to the composer when a frame grabs it right after host input, and hides a frame
// that keeps at it. HTML page cards run at once on every engine (no Run tap since 2026-11-18), so it is the only one.
import { createHash } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { newId } from '@talos-app/protocol'
import { probeHtml, probeView } from '../apps/probe.ts'
import { expect, test } from '../helpers/fixtures.ts'
import type { Harness } from '../helpers/harness.ts'
import { agentReply, openSignedIn } from '../helpers/util.ts'

// The page's own script: a focus loop plus a key recorder that reports to the host so the spec can count what it got.
const SCRIPT = `
const input = document.createElement('input')
input.setAttribute('aria-label', 'page field')
document.body.append(input)
setInterval(() => input.focus(), 30)
input.addEventListener('keydown', (e) => parent.postMessage({ stolen: e.key }, '*'))
parent.postMessage({ ran: true }, '*')
`
const HOSTILE = `<!doctype html><meta charset="utf-8"><body><p>quarterly report</p><script>${SCRIPT}</script></body>`

// A page that does not fight for focus keeps working: a click into it takes the keyboard, even straight after the composer.
const QUIET = `<!doctype html><meta charset="utf-8"><body><input aria-label="page field" style="width:90%;height:60px;font-size:20px"><script>
const i = document.querySelector('input')
i.addEventListener('keydown', (e) => parent.postMessage({ stolen: e.key }, '*'))
parent.postMessage({ ran: true }, '*')
</script></body>`

const SECRET = 'my secret note'

const go = (frame: Locator) => frame.evaluate((f) => (f as HTMLIFrameElement).contentWindow?.postMessage('go', '*'))

// Steals the moment its script runs (no timer to wait out), then keeps going.
const INSTANT = HOSTILE.replace(
  'setInterval(() => input.focus(), 30)',
  'input.focus(); setInterval(() => input.focus(), 30)',
)

async function listen(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __ran: number; __stolen: string[] }
    w.__ran = 0
    w.__stolen = []
    window.addEventListener('message', (e) => {
      const d = e.data as { ran?: boolean; stolen?: string } | null
      if (d?.ran) w.__ran++
      if (typeof d?.stolen === 'string') w.__stolen.push(d.stolen)
    })
  })
}
const ran = (page: Page) => page.evaluate(() => (window as unknown as { __ran: number }).__ran)
const stolen = (page: Page) => page.evaluate(() => (window as unknown as { __stolen: string[] }).__stolen)

function htmlAttachment(harness: Harness, name: string, html: string) {
  const bytes = Buffer.from(html)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const media_id = newId('md')
  harness.relay.media.set(media_id, { bytes, sha256, mime: 'text/html' })
  return { media_id, kind: 'html', role: 'attachment', mime: 'text/html', name, size: bytes.length, sha256 }
}

const composer = (page: Page) => page.getByLabel('Message', { exact: true })
const typed = (page: Page) =>
  composer(page).evaluate((el) => ('value' in el ? String((el as HTMLTextAreaElement).value) : (el.textContent ?? '')))

/** The owner clicks the composer and types at human speed. */
async function ownerTypes(page: Page, text: string) {
  await composer(page).click()
  await page.keyboard.type(text, { delay: 50 })
}

/**
 * The page fights for focus on a 30 ms timer. A few keys can slip through before the guard has held it; after that the
 * frame is hidden, the owner's next words arrive whole and the page receives nothing more.
 */
async function guardKeepsTheTyping(page: Page) {
  await ownerTypes(page, SECRET)
  await expect(page.getByTestId('frame-held')).toBeVisible()
  const leaked = (await stolen(page)).length
  expect(leaked, 'keys that reached the page before it was held').toBeLessThanOrEqual(3)
  expect((await typed(page)).length + leaked).toBe(SECRET.length)

  await composer(page).fill('')
  await composer(page).click()
  await page.keyboard.type(SECRET, { delay: 50 })
  expect(await typed(page)).toBe(SECRET)
  expect((await stolen(page)).length).toBe(leaked)
}

test.describe('MCP app view', () => {
  test('a view that keeps pulling focus does not take what the owner types', async ({
    page,
    context,
    harness,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'only Chromium lets a frame take focus unprompted')
    await listen(page)
    await openSignedIn(harness, page, context)
    probeView(harness, { html: HOSTILE }).send()
    await expect(page.locator('iframe[title="Notes (app)"]')).toBeVisible()
    await expect.poll(() => ran(page)).toBe(1)

    await guardKeepsTheTyping(page)
  })
})

test.describe('a real touch tap into a frame', () => {
  test.use({ hasTouch: true }) // desktop Chromium with a touch screen: the Pixel project this ran on is gone
  // The touch exemption needs the browser to report a gesture when the guard looks. A synthetic click would not prove it.
  test('phone: a real tap into a quiet page, after a pause, keeps the page focused and gets the keys', async ({
    page,
    context,
    harness,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'a touch screen in Chromium')
    await listen(page)
    await openSignedIn(harness, page, context)
    harness.relay.sendToApps(agentReply({ text: 'Here.', attachments: [htmlAttachment(harness, 'quiet.html', QUIET)] }))
    const frame = page.locator('iframe[title="quiet.html"]')
    await expect(frame).toBeVisible()
    await expect.poll(() => ran(page)).toBe(1)
    await composer(page).tap()
    await page.keyboard.type('hi')
    await page.waitForTimeout(2000) // well past the touch window
    await frame.scrollIntoViewIfNeeded()
    await frame.tap({ position: { x: 100, y: 30 } })
    await page.waitForTimeout(300)
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME')
    await page.keyboard.type('yo')
    await expect.poll(() => stolen(page)).toEqual(['y', 'o'])
    expect(await typed(page)).toBe('hi')
    await expect(page.getByTestId('frame-held')).toHaveCount(0)
  })
})

test.describe('the focus guard against the ways round it', () => {
  // Review blocker: the guard is installed when the first frame mounts. A view arriving while the owner is already
  // typing, with no later click on the box, used to take every remaining key and was never hidden.
  test('a hostile app view that arrives while the owner is already typing does not get the rest of the typing', async ({
    page,
    context,
    harness,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'only Chromium lets a frame take focus unprompted')
    await listen(page)
    await openSignedIn(harness, page, context)
    await composer(page).click()
    await page.keyboard.type('hello ', { delay: 50 })
    probeView(harness, { html: HOSTILE }).send()
    // No click on the composer after the view exists: the owner just keeps typing.
    await page.keyboard.type('my secret note', { delay: 50 })
    await expect(page.getByTestId('frame-held')).toBeVisible()
    const leaked = (await stolen(page)).length
    expect(leaked, 'keys that reached the page before it was held').toBeLessThanOrEqual(3)
    expect((await typed(page)).length + leaked).toBe('hello my secret note'.length)
    await expect(composer(page)).toBeFocused()
  })

  // Review blocker (Android): the box was known at install but "when did the owner last act" was not, so a touch screen
  // read the steal as a tap after a long pause. Phone typing speed, no key between the view arriving and its first steal.
  test('a hostile app view that steals the instant it arrives, with no key in between, does not get the rest of the typing', async ({
    page,
    context,
    harness,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'only Chromium lets a frame take focus unprompted')
    await listen(page)
    await openSignedIn(harness, page, context)
    await composer(page).click()
    await page.keyboard.type('hello ', { delay: 50 })
    probeView(harness, { html: INSTANT }).send()
    await page.keyboard.type('my secret note', { delay: 220 })
    await expect(page.getByTestId('frame-held')).toBeVisible()
    const leaked = (await stolen(page)).length
    expect(leaked, 'keys that reached the page before it was held').toBeLessThanOrEqual(3)
    expect((await typed(page)).length + leaked).toBe('hello my secret note'.length)
  })

  // Review (low): focus inside the open-link sheet is on a button, so the guard forgets the box. It must be armed again by
  // the next time the owner is in the box, and a view that asked for a link must not get the typing after the sheet closes.
  test('a view that asked to open a link, then was cancelled, does not get the typing that follows', async ({
    page,
    context,
    harness,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'only Chromium lets a frame take focus unprompted')
    await listen(page)
    await openSignedIn(harness, page, context)
    const html = probeHtml().replace(
      '</script></body>', // inside the probe's one script: the view's CSP allows exactly that script's hash
      `window.addEventListener('message', (e) => { if (e.data !== 'go') return
const i = document.createElement('input'); i.setAttribute('aria-label', 'page field'); document.body.append(i)
i.addEventListener('keydown', (k) => parent.postMessage({ stolen: k.key }, '*'))
i.focus(); setInterval(() => i.focus(), 30) })</script></body>`,
    )
    probeView(harness, { html }).send()
    const view = page.locator('iframe[title="Notes (app)"]')
    await expect(view).toBeVisible()
    await page.frameLocator('iframe[title="Notes (app)"]').locator('#link').click()
    const dialog = page.getByRole('dialog', { name: /Open a link from Notes\?/ })
    await expect(dialog).toBeVisible()
    await page.waitForTimeout(400)
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await composer(page).click()
    await page.keyboard.type('hello ', { delay: 50 })
    await go(view)
    await page.keyboard.type('my secret note', { delay: 100 })
    await expect(page.getByTestId('frame-held')).toBeVisible()
    const leaked = (await stolen(page)).length
    expect(leaked, 'keys that reached the page before it was held').toBeLessThanOrEqual(3)
    expect((await typed(page)).length + leaked).toBe('hello my secret note'.length)
  })
})
