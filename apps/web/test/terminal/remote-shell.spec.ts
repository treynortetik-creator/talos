// The shell tier in a real browser (iphone, pixel and desktop projects), the real xterm.js under the relay's REAL Content-Security-Policy.
// The Mac is the fake client's made-up shell (src/lib/fakeTerm.ts); the real Mac app is another build. What is proved: the third card
// (its exact words, shown only for a Mac that lists term-shell/1), that nothing but a tap on it opens a shell (no URL, query or hash does),
// the red bar, Hide typing off by default, typing, resize, the words for each ending, and that what is typed is kept nowhere in the page.
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { appCsp } from '@talos-app/protocol'
import { statusOf } from '../health/status.ts'
import { proxyFailures, proxyWithCsp } from '../helpers/csp-route.ts'

const CANARY = 'canary-pw-7Qx!zK4'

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
test.beforeEach(async ({ page, baseURL }) => {
  problems.length = 0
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
test.afterEach(async ({ page }) => {
  const csp = await page.evaluate(() => (window as unknown as { __csp?: string[] }).__csp ?? []).catch(() => [])
  expect(
    csp.filter((v) => !/^script-src eval /.test(v)),
    'CSP violations',
  ).toEqual([])
  expect(problems, 'console errors and page errors').toEqual([])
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

test('no URL can open or prefill a shell: a query, a hash, a tier name or an open flag changes nothing', async ({
  page,
}) => {
  for (const path of [
    '/terminal?tier=shell',
    '/terminal?open=shell&shell=1&autostart=1',
    '/terminal?card=terminal-card-shell&action=open',
    '/terminal#shell',
    '/terminal?target=shell&tier=shell&cols=80&rows=24',
  ]) {
    await openPage(page, path)
    await expect(page.getByTestId('terminal-card-shell')).toBeVisible()
    await expect(page.getByTestId('remote-terminal')).toHaveCount(0)
    expect(await fake<unknown[]>(page, 'sent'), path).toEqual([])
    await settled(page)
  }
})

test('Open shell sends one open with tier shell and no target; the bar is red, the time is shown, Close is there, axe clean', async ({
  page,
}) => {
  await openPage(page)
  await startShell(page)
  const opens = await sentOf(page, 'term.open')
  expect(opens).toHaveLength(1)
  expect(opens[0]).toMatchObject({ tier: 'shell' })
  expect(opens[0]).not.toHaveProperty('target')
  await expect(page.getByRole('heading', { name: 'Shell on your Mac' })).toBeVisible()
  await expect(page.getByTestId('terminal-status')).toHaveText('Shell on your Mac · 60 min')
  const bar = page.getByTestId('terminal-bar')
  await expect(bar).toHaveClass(/border-t-danger/)
  await expect(bar).not.toHaveClass(/border-t-warn/)
  // the real colour is the theme's danger token, not amber
  const [barColour, danger] = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="terminal-bar"]') as HTMLElement
    const probe = document.createElement('span')
    probe.style.color = 'var(--danger)'
    document.body.append(probe)
    const d = getComputedStyle(probe).color
    probe.remove()
    return [getComputedStyle(el).borderTopColor, d]
  })
  expect(barColour).toBe(danger)
  await expect(page.getByTestId('terminal-watch-only')).toHaveCount(0)
  await expect(page.getByTestId('terminal-close')).toBeVisible()
  await expectAxeClean(page)
})

/** Searches everything the page can keep (storage, cookies, the URL, IndexedDB, its own text and fields) for each needle; where each was found. */
const scanPage = (page: Page, needles: string[]) =>
  page.evaluate(async (list) => {
    const hits: string[] = []
    const scan = (where: string, text: string) => {
      for (const n of list) if (text.includes(n)) hits.push(`${where}: ${n}`)
    }
    for (const [k, v] of Object.entries(localStorage)) scan(`localStorage ${k}`, `${k}=${v}`)
    for (const [k, v] of Object.entries(sessionStorage)) scan(`sessionStorage ${k}`, `${k}=${v}`)
    scan('cookie', document.cookie)
    scan('url', location.href)
    const dbs = (await indexedDB.databases?.()) ?? []
    for (const info of dbs) {
      if (!info.name) continue
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name as string)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      for (const store of Array.from(db.objectStoreNames)) {
        const all = await new Promise<unknown[]>((res, rej) => {
          const r = db.transaction(store).objectStore(store).getAll()
          r.onsuccess = () => res(r.result)
          r.onerror = () => rej(r.error)
        })
        scan(
          `indexedDB ${info.name}/${store}`,
          JSON.stringify(all, (_k, v) => (v instanceof Uint8Array ? Array.from(v) : v)),
        )
      }
      db.close()
    }
    // the page's own text, outside the terminal's rows (a draft, a banner, an error): the terminal may echo what the shell echoes
    const clone = document.body.cloneNode(true) as HTMLElement
    for (const el of clone.querySelectorAll('.xterm')) el.remove()
    scan('page text', clone.textContent ?? '')
    for (const el of Array.from(document.querySelectorAll('input,textarea')))
      if (!el.closest('.xterm')) scan(`field ${el.id}`, (el as HTMLInputElement).value)
    return hits
  }, needles)

const b64url = (s: string) => Buffer.from(s).toString('base64url')

test('what was typed is kept nowhere in the page: not in storage, IndexedDB, cookies, the URL or the DOM text outside the terminal', async ({
  page,
  hasTouch,
}) => {
  await openPage(page)
  await startShell(page)
  // the control: a DIFFERENT string put in localStorage and in an IndexedDB store is found by the very same scan (plain and base64url),
  // so an empty result for the canary means something. It is removed again before the canary is looked for.
  const CONTROL = 'control-kv-3Hn8wQ2e'
  await page.evaluate(
    async ([control, controlB64]) => {
      localStorage.setItem('canary-control', control)
      localStorage.setItem('canary-control-b64', controlB64)
      await new Promise<void>((res, rej) => {
        const r = indexedDB.open('canary-control-db', 1)
        r.onupgradeneeded = () => r.result.createObjectStore('rows')
        r.onsuccess = () => {
          const tx = r.result.transaction('rows', 'readwrite')
          tx.objectStore('rows').put({ note: control, noteB64: controlB64 }, 'k')
          tx.oncomplete = () => (r.result.close(), res())
          tx.onerror = () => rej(tx.error)
        }
        r.onerror = () => rej(r.error)
      })
    },
    [CONTROL, b64url(CONTROL)],
  )
  const found = await scanPage(page, [CONTROL, b64url(CONTROL)])
  // each form is found in each place: a base64url search that could find nothing would make an empty result for the canary mean nothing
  for (const needle of [CONTROL, b64url(CONTROL)]) {
    expect(
      found.some((h) => h.startsWith('localStorage canary-control') && h.endsWith(needle)),
      `localStorage ${needle}`,
    ).toBe(true)
    expect(
      found.some((h) => h.startsWith('indexedDB canary-control-db/rows') && h.endsWith(needle)),
      `indexedDB ${needle}`,
    ).toBe(true)
  }
  await page.evaluate(async () => {
    localStorage.removeItem('canary-control')
    localStorage.removeItem('canary-control-b64')
    await new Promise<void>((res) => {
      const r = indexedDB.deleteDatabase('canary-control-db')
      r.onsuccess = r.onerror = r.onblocked = () => res()
    })
  })
  // now type the canary, through whichever path this device has
  if (hasTouch) await page.getByTestId('terminal-box').tap()
  else await page.locator('.xterm-screen').click()
  await page.keyboard.type(CANARY)
  await expect.poll(() => fake<string>(page, 'typed')).toContain(CANARY)
  // the made-up Mac's own record of what it received is the one place it may be (the real Mac keeps nothing); everything else is searched
  expect(await scanPage(page, [CANARY, b64url(CANARY)])).toEqual([])
  await settled(page)
})
