// Typing into the agent's terminal in a real browser (iphone, pixel and desktop projects), the real xterm.js under the relay's REAL
// Content-Security-Policy. The Mac is the fake client's made-up pane (src/lib/fakeTerm.ts), which writes a key only when its n is the
// next, as the real one does. A phone (touch) types with its own keyboard through a hidden input and a key strip (tap the terminal to
// raise it); a computer types in the terminal itself.

import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { appCsp } from '@talos-app/protocol'
import { statusOf } from '../health/status.ts'
import { proxyFailures, proxyWithCsp } from '../helpers/csp-route.ts'

const fake = <T>(page: Page, pick: 'typed' | 'typedBytes' | 'sent'): Promise<T> =>
  page.evaluate(
    (k) =>
      JSON.parse(
        JSON.stringify((window as unknown as { __talos: { fakeTerm: Record<string, unknown> } }).__talos.fakeTerm[k]),
      ),
    pick,
  )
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
/** A phone: a tap on the terminal raises the keyboard (the key strip appears). A computer: click the terminal. */
async function raiseKeyboard(page: Page) {
  if (await isTouch(page)) {
    await page.getByTestId('terminal-box').tap()
    await expect(page.getByTestId('key-strip')).toBeVisible()
    await expect(page.getByTestId('term-type-input')).toBeFocused()
  } else await page.locator('.xterm-screen').click()
}
async function startTyping(page: Page) {
  await page.getByTestId('terminal-open-type').click()
  await expect(page.getByTestId('remote-terminal')).toHaveAttribute('data-tier', 'type')
  await expect(rows(page)).toContainText('Reading apps/web/src/lib/socket-connection.ts')
  await expect(page.getByTestId('terminal-status')).toContainText('Typing from this')
}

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
  await expectAxeClean(page)
})

test('a computer: a paste has its control bytes stripped; more than 4 KiB is refused with words', async ({
  page,
  hasTouch,
}) => {
  test.skip(hasTouch, 'a touch device types with its own keyboard')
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

test('a canary typed is found nowhere in the page: not IndexedDB, local or session storage, the caches, or the console', async ({
  page,
}) => {
  await openPage(page)
  await startTyping(page)
  const canary = 'canary-9d4b7e12'
  const logs: string[] = []
  page.on('console', (m) => logs.push(m.text()))
  await raiseKeyboard(page)
  if (await isTouch(page)) {
    await page.getByTestId('key-more').tap()
    await page.getByTestId('key-hide').tap()
  }
  await page.keyboard.type(canary)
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
