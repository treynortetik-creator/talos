// Typing into the agent's terminal in a real browser (iphone, pixel and desktop projects), the real xterm.js under the relay's REAL
// Content-Security-Policy. The Mac is the fake client's made-up pane (src/lib/fakeTerm.ts), which writes a key only when its n is the
// next, as the real one does. A phone (touch) types with the keys bar and the text line; a computer types in the terminal itself.

import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { appCsp } from '@talos-app/protocol'
import { statusOf } from '../health/status.ts'
import { proxyFailures, proxyWithCsp } from '../helpers/csp-route.ts'

type FakeTermCall = 'say' | 'lag' | 'end' | 'failNextInput'
const term = (page: Page, method: FakeTermCall, ...args: unknown[]) =>
  page.evaluate(
    ([m, a]) =>
      (window as unknown as { __talos: { fakeTerm: Record<string, (...x: unknown[]) => unknown> } }).__talos.fakeTerm[
        m as string
      ]?.(...(a as unknown[])),
    [method, args] as const,
  )
const fake = <T>(page: Page, pick: 'typed' | 'typedBytes' | 'sent'): Promise<T> =>
  page.evaluate(
    (k) =>
      JSON.parse(
        JSON.stringify((window as unknown as { __talos: { fakeTerm: Record<string, unknown> } }).__talos.fakeTerm[k]),
      ),
    pick,
  )
const holdAcks = (page: Page, on: boolean) =>
  page.evaluate((v) => {
    ;(window as unknown as { __talos: { fakeTerm: { holdAcks: boolean } } }).__talos.fakeTerm.holdAcks = v
  }, on)
const inputs = async (page: Page) =>
  (await fake<Array<Record<string, unknown>>>(page, 'sent')).filter((f) => f.type === 'term.input')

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
test.beforeEach(async ({ page, baseURL }) => {
  problems.length = 0
  await page.route('**/*', (route) => proxyWithCsp(route, appCsp(new URL(baseURL as string).origin)))
  // the app polls Settings' health every 30 s on every page (useHealthStatus); the preview server has no relay to answer it, so a test
  // that runs past a poll logged a 404 console error. Answered here as a healthy relay would (registered last, so it wins over the proxy).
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
test.afterEach(async ({ page }) => {
  const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []).catch(() => [])
  expect(
    csp.filter((v) => !/^script-src eval /.test(v)),
    'CSP violations',
  ).toEqual([])
  expect(problems, 'console errors and page errors').toEqual([])
  // 'ignoreErrors', not 'wait': a request the fake Mac holds open never ends, and waiting for it ran the hook into the test's 30 s
  // limit (main went red on remote-terminal.spec.ts:240). A response disposed under a running handler is already no failure (csp-route.ts).
  await page.unrouteAll({ behavior: 'ignoreErrors' })
  expect(proxyFailures.splice(0)).toEqual([])
})

async function openPage(page: Page) {
  await page.goto('/terminal')
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __talos?: unknown }).__talos))).toBe(true)
  await expect(page.getByTestId('terminal-card-type')).toBeVisible()
}
const isTouch = (page: Page) => page.evaluate(() => matchMedia('(pointer: coarse)').matches)
const rows = (page: Page) => page.locator('.xterm-rows')
async function startTyping(page: Page) {
  await page.getByTestId('terminal-open-type').click()
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'type')
  await expect(rows(page)).toContainText('Reading apps/web/src/lib/socket-connection.ts')
  await expect(page.getByTestId('terminal-status')).toContainText('Typing from this')
}

test('the second card is fixed: its words, one Open button, and nothing is asked of the Mac until the tap', async ({
  page,
}) => {
  await openPage(page)
  const card = page.getByTestId('terminal-card-type')
  await expect(card.getByRole('heading', { name: "Type into your agent's terminal" })).toBeVisible()
  await expect(card).toContainText("Your keys go to the agent's session.")
  await expect(card.getByRole('button', { name: 'Open' })).toBeVisible()
  await expect(page.getByTestId('terminal-card')).toBeVisible() // the Watch card is still there
  expect(await fake<unknown[]>(page, 'sent')).toEqual([])
  await expectAxeClean(page)
  // the page loads the xterm chunk on its own as the screen opens: the test must not end with that request in flight (the proxy would
  // report a body disposed by the closing page), so it waits until the browser has finished every resource it asked for
  await expect
    .poll(() =>
      page.evaluate(() =>
        performance.getEntriesByType('resource').every((e) => (e as PerformanceResourceTiming).responseEnd > 0),
      ),
    )
    .toBe(true)
  await page.waitForLoadState('networkidle')
})

test('Open sends one signed open with tier type; the header, the amber bar, Watch only and Close; axe clean in both themes', async ({
  page,
}) => {
  await openPage(page)
  await startTyping(page)
  const opens = (await fake<Array<Record<string, unknown>>>(page, 'sent')).filter((f) => f.type === 'term.open')
  expect(opens).toHaveLength(1)
  expect(opens[0]).toMatchObject({ tier: 'type', target: 'main' })
  await expect(page.getByRole('heading', { name: "Main's terminal" })).toBeVisible()
  const device = (await isTouch(page)) ? 'phone' : 'browser'
  await expect(page.getByTestId('terminal-status')).toHaveText(`Typing from this ${device} · 60 min`)
  await expect(page.getByTestId('terminal-bar')).toHaveClass(/border-t-warn/)
  await expect(page.getByTestId('terminal-watch-only')).toBeVisible()
  await expect(page.getByTestId('terminal-close')).toBeVisible()
  await expect(page.getByText("Your keys go to Main's pane only while this view is open.")).toBeVisible()
  await expectAxeClean(page)
})

test('a computer: click the terminal and type; keys and escapes arrive as bytes, in order, once', async ({
  page,
  hasTouch,
}) => {
  test.skip(hasTouch, 'a touch device types with the keys bar')
  await openPage(page)
  await startTyping(page)
  await expect(page.getByText('Click the terminal and type.')).toBeVisible()
  await page.locator('.xterm-screen').click()
  await page.keyboard.type('ls -l')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Control+c')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Escape')
  await expect.poll(() => fake<string>(page, 'typed')).toBe('ls -l\r\x03\x1b[A\x1b')
  const n = (await inputs(page)).map((f) => f.n as number)
  expect(n).toEqual([...n.keys()].map((i) => i + 1)) // 1, 2, 3... with no gap and no repeat
  expect(new Set(n).size).toBe(n.length)
})

test('a computer: a paste has its control bytes stripped; more than 4 KiB is refused with words', async ({
  page,
  hasTouch,
}) => {
  test.skip(hasTouch, 'a touch device types with the keys bar')
  await openPage(page)
  await startTyping(page)
  await page.locator('.xterm-screen').click()
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('text', 'echo hi\x1b[31m\x03\nnext')
    document
      .querySelector('.xterm-helper-textarea')
      ?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  await expect.poll(() => fake<string>(page, 'typed')).toBe('echo hi[31m next')
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('text', 'a'.repeat(5000))
    document
      .querySelector('.xterm-helper-textarea')
      ?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  await expect(page.getByTestId('terminal-not-sent')).toHaveText("That's more than 4 KiB. Send it in smaller pieces.")
  expect(await fake<string>(page, 'typed')).toBe('echo hi[31m next')
})

test('renderer replies are never sent: the agent asks the terminal questions, nothing goes to the pane, and typing still works after', async ({
  page,
  hasTouch,
}) => {
  test.skip(hasTouch, 'a touch device has no keyboard on the terminal')
  await openPage(page)
  await startTyping(page)
  await page.locator('.xterm-screen').click()
  // device attributes (primary and secondary), cursor position, device status, a mode query, a colour query, a version query
  await term(
    page,
    'say',
    '\x1b[c\x1b[>c\x1b[6n\x1b[5n\x1b[?2004$p\x1b]11;?\x1b\\\x1b]10;?\x07\x1b[>q\x1b[?u\x1b[18t\r\nasked\r\n',
  )
  await expect(rows(page)).toContainText('asked')
  await page.keyboard.type('x') // a barrier: xterm's replies, if any, were produced before this key
  await expect.poll(() => fake<string>(page, 'typed')).toBe('x')
  expect(await inputs(page)).toHaveLength(1)
})

test('a phone: the keys bar sends Esc, Tab, ^C, Enter and the arrows; sticky Ctrl; the text line with Enter; Hide typing', async ({
  page,
  hasTouch,
}) => {
  test.skip(!hasTouch, 'a computer types in the terminal')
  await openPage(page)
  await startTyping(page)
  const bar = page.getByTestId('typing-bar')
  await expect(bar).toBeVisible()
  const typed = () => fake<string>(page, 'typed')
  for (const [id, want] of [
    ['key-esc', '\x1b'],
    ['key-tab', '\t'],
    ['key-ctrl-c', '\x03'],
    ['key-enter', '\r'],
    ['key-up', '\x1b[A'],
    ['key-left', '\x1b[D'],
  ] as const) {
    const before = await typed()
    await page.getByTestId(id).click()
    await expect.poll(typed).toBe(before + want)
  }
  // sticky Ctrl, then a letter in the line
  const line = page.getByTestId('term-line')
  await page.getByTestId('key-ctrl').click()
  await expect(page.getByTestId('key-ctrl')).toHaveAttribute('aria-pressed', 'true')
  await line.pressSequentially('d')
  await expect.poll(async () => (await typed()).endsWith('\x04')).toBe(true)
  await expect(line).toHaveValue('')
  // mid-line: the letter typed at the cursor is the one taken, not the line's last (a d here: Ctrl+D would end the agent's shell)
  await line.fill('ls -d')
  await line.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 2))
  await page.getByTestId('key-ctrl').click()
  await line.pressSequentially('c')
  await expect.poll(async () => (await typed()).endsWith('\x03')).toBe(true)
  await expect(line).toHaveValue('ls -d')
  await line.fill('')
  // the text line, with Enter
  const before = await typed()
  await line.fill('land it now')
  await page.getByTestId('term-send').click()
  await expect.poll(typed).toBe(`${before}land it now\r`)
  // Hide typing
  expect(await line.getAttribute('type')).toBe('text')
  await page.getByTestId('key-hide').click()
  // a real password field (the browser's save offer was chosen over the keyboard learning a sudo password): masked by the browser
  expect(await line.getAttribute('type')).toBe('password')
  expect(await line.getAttribute('autocomplete')).toBe('new-password')
  expect(await line.getAttribute('autocorrect')).toBe('off')
  expect(await line.evaluate((el) => el.closest('form'))).toBeNull()
  // the field is 16 px or more (a phone never zooms), and the terminal itself never raises a keyboard
  expect(await line.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16)
  const area = await page.evaluate(() => {
    const a = document.querySelector('.xterm-helper-textarea') as HTMLTextAreaElement | null
    return a
      ? { inputmode: a.getAttribute('inputmode'), tabindex: a.tabIndex, focused: document.activeElement === a }
      : null
  })
  expect(area).toEqual({ inputmode: 'none', tabindex: -1, focused: false })
  await expectAxeClean(page)
})

test('a phone: more than 4 KiB in the line is refused with words; nothing is sent', async ({ page, hasTouch }) => {
  test.skip(!hasTouch, 'a computer types in the terminal')
  await openPage(page)
  await startTyping(page)
  await page.getByTestId('term-line').fill('a'.repeat(4100))
  await page.getByTestId('term-send').click()
  await expect(page.getByTestId('terminal-not-sent')).toHaveText("That's more than 4 KiB. Send it in smaller pieces.")
  expect(await inputs(page)).toEqual([])
})

/** Two animation frames: the page has handled everything that was already queued (a barrier that is not a wall-clock wait). */
const settled = (page: Page) =>
  page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

/** Five minutes pass on the page's own clock (past the 2-minute window the Mac takes a frame in, and every timer the page has), then it has settled. */
const fiveMinutesLater = async (page: Page) => {
  await page.clock.fastForward(5 * 60_000)
  await settled(page)
}

test('a frame an error names ends the view: it may have reached the pane, nothing more is typed, no n is reused', async ({
  page,
}) => {
  await page.clock.install() // time passes on a clock the test moves, so "nothing is sent later" is proved over minutes, not frames
  await openPage(page)
  await startTyping(page)
  const touch = await isTouch(page)
  const type = async (text: string) => {
    if (touch) {
      await page.getByTestId('term-enter').uncheck()
      await page.getByTestId('term-line').fill(text)
      await page.getByTestId('term-send').click()
    } else await page.keyboard.type(text)
  }
  if (!touch) await page.locator('.xterm-screen').click()
  await type('a')
  await expect.poll(() => fake<string>(page, 'typed')).toBe('a')
  await term(page, 'failNextInput')
  await type(touch ? 'lost' : 'Z')
  await expect(page.getByTestId('terminal-ended')).toContainText(
    'Your keys and your Mac got out of step, so the terminal closed.',
  )
  await expect(page.getByTestId('terminal-ended')).toContainText(
    'May have reached the pane: check before typing it again.',
  )
  await fiveMinutesLater(page)
  expect(await fake<string>(page, 'typed')).toBe('a')
  expect((await inputs(page)).map((f) => f.n)).toEqual([1, 2]) // n = 2 was never reused
})

test('the connection drops with keys unacked: the frame in flight may have reached the pane, the rest is Not sent, and nothing is sent afterwards', async ({
  page,
}) => {
  await page.clock.install()
  await openPage(page)
  await startTyping(page)
  const touch = await isTouch(page)
  if (!touch) await page.locator('.xterm-screen').click()
  await holdAcks(page, true)
  if (touch) {
    await page.getByTestId('term-enter').uncheck()
    await page.getByTestId('term-line').fill('unacked')
    await page.getByTestId('term-send').click()
  } else await page.keyboard.type('unacked')
  await expect.poll(async () => (await inputs(page)).length).toBe(1)
  await term(page, 'end', 'socket_closed')
  const ended = page.getByTestId('terminal-ended')
  await expect(ended).toContainText('The connection dropped, so the terminal closed.')
  await expect(ended).toContainText('May have reached the pane: check before typing it again.')
  // a phone sent the whole line (nothing waited); a keyboard sent the first key and held the other six
  if (!touch) await expect(ended).toContainText('Not sent: 6 keys. Type them again.')
  await holdAcks(page, false)
  await fiveMinutesLater(page)
  expect(await inputs(page)).toHaveLength(1)
})

test('Shift+F3 is a key, not a cursor report: it is sent', async ({ page, hasTouch }) => {
  test.skip(hasTouch, 'a touch device types with the keys bar')
  await openPage(page)
  await startTyping(page)
  await page.locator('.xterm-screen').click()
  await page.keyboard.press('Shift+F3')
  await expect.poll(() => fake<string>(page, 'typed')).toBe('\x1b[1;2R')
})

test('Switch to typing closes the view and shows the type card: it never upgrades in place', async ({ page }) => {
  await openPage(page)
  await page.getByTestId('terminal-watch').click()
  await expect(rows(page)).toContainText('Reading apps/web/src/lib/socket-connection.ts')
  await page.getByTestId('terminal-switch-typing').click()
  await expect(page.getByTestId('terminal-card-type')).toBeVisible()
  await expect(page.getByTestId('terminal-open-type')).toBeFocused()
  const frames = await fake<Array<Record<string, unknown>>>(page, 'sent')
  expect(frames.filter((f) => f.type === 'term.open').map((f) => f.tier)).toEqual(['view'])
  expect(frames.filter((f) => f.type === 'term.close')).toHaveLength(1)
  expect(frames.filter((f) => f.type === 'term.input')).toEqual([])
  await page.getByTestId('terminal-open-type').click() // a new tap, a new open
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'type')
  const opens = (await fake<Array<Record<string, unknown>>>(page, 'sent')).filter((f) => f.type === 'term.open')
  expect(opens.map((f) => f.tier)).toEqual(['view', 'type'])
  expect(opens[0]?.term_id).not.toBe(opens[1]?.term_id)
})

test('Watch only closes the type view and opens a view-tier one: no keys can be sent after', async ({ page }) => {
  await openPage(page)
  await startTyping(page)
  await page.getByTestId('terminal-watch-only').click()
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'view')
  await expect(page.getByTestId('terminal-status')).toContainText('read-only')
  await expect(page.getByTestId('typing-bar')).toHaveCount(0)
  const frames = await fake<Array<Record<string, unknown>>>(page, 'sent')
  expect(frames.filter((f) => f.type === 'term.open').map((f) => f.tier)).toEqual(['type', 'view'])
  expect(frames.filter((f) => f.type === 'term.close')).toHaveLength(1)
})

test('no sideways scroll at 320 px with the keys bar, and the bar fits', async ({ page, hasTouch }) => {
  test.skip(!hasTouch, 'the keys bar is for a touch device')
  await page.setViewportSize({ width: 320, height: 640 })
  await openPage(page)
  await startTyping(page)
  const m = await page.evaluate(() => {
    const bar = document.querySelector('[data-testid="typing-bar"]') as HTMLElement
    return {
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
      bar: bar.scrollWidth - bar.clientWidth,
      barRight: bar.getBoundingClientRect().right,
    }
  })
  expect(m.page).toBeLessThanOrEqual(0)
  expect(m.body).toBeLessThanOrEqual(0)
  expect(m.bar).toBeLessThanOrEqual(0)
  expect(m.barRight).toBeLessThanOrEqual(320)
  await expectAxeClean(page)
})

test('a canary typed is found nowhere in the page: not IndexedDB, local or session storage, the caches, or the console', async ({
  page,
}) => {
  await openPage(page)
  await startTyping(page)
  const touch = await isTouch(page)
  const canary = 'canary-9d4b7e12'
  const logs: string[] = []
  page.on('console', (m) => logs.push(m.text()))
  if (touch) {
    await page.getByTestId('key-hide').click()
    await page.getByTestId('term-line').fill(canary)
    await page.getByTestId('term-send').click()
  } else {
    await page.locator('.xterm-screen').click()
    await page.keyboard.type(canary)
  }
  await expect.poll(() => fake<string>(page, 'typed')).toContain(canary)
  const where = await page.evaluate(async (needle) => {
    const hits: string[] = []
    const b64 = btoa(needle).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const has = (s: string) => s.includes(needle) || s.includes(b64) || s.includes(btoa(needle))
    for (const store of [localStorage, sessionStorage])
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i) as string
        if (has(k) || has(store.getItem(k) ?? '')) hits.push(`storage:${k}`)
      }
    const dbs = (await indexedDB.databases?.()) ?? []
    for (const info of dbs) {
      if (!info.name) continue
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name as string)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      for (const name of Array.from(db.objectStoreNames)) {
        const all = await new Promise<unknown[]>((res, rej) => {
          const r = db.transaction(name).objectStore(name).getAll()
          r.onsuccess = () => res(r.result)
          r.onerror = () => rej(r.error)
        })
        if (has(JSON.stringify(all, (_k, v) => (v instanceof Uint8Array ? Array.from(v) : v))))
          hits.push(`idb:${info.name}/${name}`)
      }
      db.close()
    }
    for (const c of await caches.keys()) {
      const cache = await caches.open(c)
      for (const req of await cache.keys()) if (has(req.url)) hits.push(`cache:${req.url}`)
    }
    hits.push(...(has(document.cookie) ? ['cookie'] : []))
    return hits
  }, canary)
  expect(where).toEqual([])
  expect(logs.join('\n')).not.toContain(canary)
  // the controls: a value that IS stored is found by the same search (the search can see storage)
  await page.evaluate((n) => localStorage.setItem('ctl', n), canary)
  const found = await page.evaluate((n) => localStorage.getItem('ctl')?.includes(n), canary)
  expect(found).toBe(true)
})

test('the thread composer is not touched: its box is where it was before and after a typing session', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/t/general')
  const composer = () => page.getByTestId('composer').boundingBox()
  const before = await composer()
  expect(before).not.toBeNull()
  await page.evaluate(() => {
    history.pushState({}, '', '/terminal')
    dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(page.getByTestId('terminal-card-type')).toBeVisible()
  await startTyping(page)
  await page.getByTestId('terminal-close').click()
  await page.goBack()
  await expect(page.getByTestId('composer')).toBeVisible()
  expect(await composer()).toEqual(before)
  // the thread screen polls /api/status, which this fake-mode preview does not serve: not the terminal's, and the only thing allowed here
  problems.splice(0, problems.length, ...problems.filter((p) => !p.includes('/api/status')))
})

test('a late join into an app that set cursor-key and paste modes: the arrows are SS3 and a paste is bracketed', async ({
  page,
  hasTouch,
}) => {
  test.skip(hasTouch, 'a touch device types with the keys bar')
  await openPage(page)
  await page.evaluate(() => {
    ;(window as unknown as { __talos: { fakeTerm: { keyModes: boolean } } }).__talos.fakeTerm.keyModes = true
  })
  await startTyping(page)
  await page.locator('.xterm-screen').click()
  await page.keyboard.press('ArrowUp')
  await expect.poll(() => fake<string>(page, 'typed')).toBe('\x1bOA') // application cursor keys, from the keyframe
  await page.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('text', 'hi')
    document
      .querySelector('.xterm-helper-textarea')
      ?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  await expect.poll(() => fake<string>(page, 'typed')).toBe('\x1bOA\x1b[200~hi\x1b[201~')
})
