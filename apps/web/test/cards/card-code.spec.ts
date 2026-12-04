// A `peer link` card's pairing code, in the REAL app (fake Mac): the owner taps the card's button, the code is shown at once in a
// sheet with Copy and Dismiss, Copy puts exactly the code on the clipboard (stubbed: a test never touches the real one), Dismiss takes
// it off the page, and afterwards the code is in no storage the page has: no IndexedDB database, no localStorage, no sessionStorage.
// While it is shown the sheet is marked data-no-capture, so a bug report's picture leaves it out. The scan has a control that finds
// a planted copy in all three. Runs on iphone, pixel and desktop.
import { expect, type Page, test } from '@playwright/test'
import { bindingFrom, Card, type CardT, payloadHash } from '@talos-app/protocol'

test.use({ bypassCSP: true })

const NOW = '2026-10-28T16:00:00.000Z'
const COMMAND = 'talos-app peer link work'
const card = (() => {
  const field = (key: string, label: string, value: string) => ({ key, label, value, editable: false, multiline: true })
  const c = Card.parse({
    id: 'c_01JBF3V7Q8K2M4N6P8R0S97101',
    thread_id: 'general',
    kind: 'decision',
    title: 'Link the other Talos',
    destination: [],
    body: 'Makes a one-time code you give to your other Talos.',
    body_format: 'plain',
    fields: [
      field(
        'talos_cli_plain',
        'What will happen',
        '1. Makes a one-time pairing code for work, and shows it to you once.',
      ),
      field('talos_cli', 'Details', COMMAND),
      field('talos_cli_hash', 'Commands check', `sha256:${'1'.repeat(64)}`),
    ],
    attachments: [],
    primary_label: 'Make a code',
    kill_label: 'Not now',
    allow_edit: false,
    allow_revise: true,
    risk: 'low',
    origin: 'chat',
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending',
    created_at: '2026-10-28T15:59:00.000Z',
    expires_at: '2026-10-28T17:00:00.000Z',
  }) as CardT
  c.payload_hash = payloadHash(bindingFrom(c))
  return c
})()

type Talos = { store: { getState: () => any; setState: (s: any) => void }; sent: Array<Record<string, unknown>> }
const FAKE = 'fake-code-'
/** Every storage the page has, as text: all IndexedDB databases and stores, localStorage and sessionStorage. */
const storages = (page: Page) =>
  page.evaluate(async () => {
    const out: unknown[] = [{ ...localStorage }, { ...sessionStorage }]
    for (const info of (await indexedDB.databases?.()) ?? []) {
      if (!info.name) continue
      const db = await new Promise<IDBDatabase>((res, rej) => {
        const r = indexedDB.open(info.name as string)
        r.onsuccess = () => res(r.result)
        r.onerror = () => rej(r.error)
      })
      for (const name of Array.from(db.objectStoreNames)) {
        out.push(
          await new Promise((res, rej) => {
            const r = db.transaction(name).objectStore(name).getAll()
            r.onsuccess = () => res(r.result)
            r.onerror = () => rej(r.error)
          }),
        )
      }
      db.close()
    }
    return JSON.stringify(out)
  })

async function openCard(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __copied: string[] }
    w.__copied = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (t: string) => void w.__copied.push(t) },
    })
  })
  await page.clock.install({ time: new Date(NOW) })
  await page.goto('/threads')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await page.evaluate((c) => {
    const t = (window as unknown as { __talos: Talos }).__talos
    const s = t.store.getState()
    t.store.setState({ ...s, cards: [...s.cards, c] })
    window.history.pushState({}, '', `/card/${c.id}`)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, card)
  const face = page.locator(`[data-card-id="${card.id}"]`)
  await expect(face).toBeVisible()
  return face
}

test('tap, see the code, Copy, Dismiss; afterwards it is in no storage', async ({ page }) => {
  const face = await openCard(page)
  await face.getByRole('button', { name: 'Make a code', exact: true }).click()
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as { __talos: Talos }).__talos.sent.some((f) => f.type === 'card.resolve'),
      ),
    )
    .toBe(true)

  // at once, in a sheet that holds the code and is left out of a bug report's picture
  const sheet = page.getByRole('dialog', { name: 'Pairing code' })
  await expect(sheet).toBeVisible()
  await expect(sheet).toHaveAttribute('data-no-capture', '')
  const value = page.getByTestId('card-code-value')
  const code = (await value.textContent()) ?? ''
  expect(code).toContain(`talos-link:relay.example.com/cn_`)
  expect(code).toContain(FAKE)
  // the card's own result says only that a code was made
  const result = await page.evaluate(
    (id) =>
      (window as unknown as { __talos: Talos }).__talos.store.getState().cards.find((c: { id: string }) => c.id === id)
        ?.result,
    card.id,
  )
  expect(result.text).toBe('Pairing code created')
  await expect(face).not.toContainText('talos-link')

  // Copy puts exactly the code on the (stubbed) clipboard
  await sheet.getByRole('button', { name: 'Copy' }).click()
  await expect(sheet.getByRole('status')).toHaveText('Copied')
  expect(await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied)).toEqual([code])
  // no live region holds the code, so nothing speaks it by itself
  for (const live of await sheet.locator('[aria-live], [role="status"], [role="alert"]').all())
    expect(await live.textContent()).not.toContain('talos-link')

  // Dismiss takes it off the page
  await sheet.getByRole('button', { name: 'Dismiss' }).click()
  await expect(sheet).toHaveCount(0)
  expect(await page.content()).not.toContain(FAKE)

  // in no storage the page has; the scan finds a planted copy in each (the control)
  const after = await storages(page)
  expect(after).not.toContain(FAKE)
  expect(after).not.toContain('talos-link:')
  await page.evaluate((c) => {
    localStorage.setItem('planted', c)
    sessionStorage.setItem('planted', c)
  }, code)
  const planted = await storages(page)
  expect(planted.split(code).length - 1).toBe(2)
  await page.evaluate(
    (c) =>
      new Promise<void>((res, rej) => {
        const open = indexedDB.open('planted-control', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('s')
        open.onsuccess = () => {
          const tx = open.result.transaction('s', 'readwrite')
          tx.objectStore('s').put({ text: c }, 'k')
          tx.oncomplete = () => (open.result.close(), res())
          tx.onerror = () => rej(tx.error)
        }
      }),
    code,
  )
  expect((await storages(page)).split(code).length - 1).toBe(3)
})

test('a reload forgets it: the sheet is not back and the code is nowhere', async ({ page }) => {
  const face = await openCard(page)
  await face.getByRole('button', { name: 'Make a code', exact: true }).click()
  const sheet = page.getByRole('dialog', { name: 'Pairing code' })
  await expect(sheet).toBeVisible()
  await page.reload()
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await expect(page.getByRole('dialog', { name: 'Pairing code' })).toHaveCount(0)
  expect(await page.content()).not.toContain(FAKE)
  expect(await storages(page)).not.toContain(FAKE)
})
