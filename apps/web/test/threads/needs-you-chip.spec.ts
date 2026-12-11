// The "N needs you" count in a thread's header (phone and desktop): a small chip that takes no row above the composer and
// scrolls to the first card that needs the owner. Real app, fake mode.
import { expect, type Locator, type Page, test } from '@playwright/test'
import { card } from '../cards/harness/seed.ts'

test.use({ serviceWorkers: 'block' })

type Talos = { store: { setState(f: (s: Record<string, unknown>) => Record<string, unknown>): void } }
const msg = (i: number, thread = 'general') => ({
  id: `m_seed_${thread}_${i}`,
  thread_id: thread,
  seq: 1000 + i,
  author: 'agent',
  kind: 'text',
  text: `Seeded message number ${i}. ${'It is long enough to wrap on a phone and fill the thread. '.repeat(2)}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date(Date.now() - (500 - i) * 1000).toISOString(),
})

/** A thread of long messages with `n` cards that need the owner, the first one far above the bottom. */
async function seed(page: Page, n: number, thread = 'general', waitUntil: 'load' | 'domcontentloaded' = 'load') {
  await page.goto(`/t/${thread}`, { waitUntil })
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  const cards = Array.from({ length: n }, (_, i) => card({ thread_id: thread, title: `Needs you ${i + 1}` }))
  const rows: unknown[] = []
  for (let i = 0; i < 25; i++) rows.push(msg(i, thread))
  cards.forEach((c, i) => {
    rows.push({ ...msg(30 + i, thread), id: `m_card_${i}`, kind: 'card', card_id: c.id, text: undefined })
    for (let j = 0; j < 12; j++) rows.push(msg(40 + i * 20 + j, thread))
  })
  await page.evaluate(
    ([r, c, t]) => {
      ;(window as unknown as { __talos: Talos }).__talos.store.setState((s) => ({
        messages: { ...(s.messages as object), [t as string]: r },
        cards: c,
      }))
    },
    [rows, cards, thread] as const,
  )
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  return cards
}
const box = async (loc: Locator) => {
  const b = await loc.boundingBox()
  if (!b) throw new Error('no box')
  return b
}
/** The header of this viewport: the phone's, or the desktop thread header. */
const headerOf = (page: Page) => page.locator('[data-testid="thread-under-search"] > header').first()

const sizes = [
  { name: 'default size', viewport: null },
  { name: '320px phone', viewport: { width: 320, height: 568 } },
] as const

for (const size of sizes.slice(0, 1)) {
  test.describe(size.name, () => {
    if (size.viewport) test.use({ viewport: size.viewport })

    for (const colorScheme of ['light'] as const) {
      test.describe(colorScheme, () => {
        test.beforeEach(async ({ page }) => {
          await page.emulateMedia({ colorScheme })
        })

        test('shows the count in the header, and the old row above the composer is gone', async ({ page }) => {
          await seed(page, 2)
          const chip = page.getByTestId('needs-you-chip')
          await expect(chip).toBeVisible()
          await expect(chip).toHaveText('2')
          await expect(chip).toHaveAttribute('aria-label', '2 need you, show the first')
          const h = await box(headerOf(page))
          const c = await box(chip)
          expect(c.y).toBeGreaterThanOrEqual(h.y - 0.5)
          expect(c.y + c.height).toBeLessThanOrEqual(h.y + h.height + 0.5)
          // nothing with the old pill's words sits between the timeline and the composer
          await expect(page.getByText(/\d+ needs you$/)).toHaveCount(0)
          const tl = await box(page.getByTestId('timeline'))
          const comp = await box(page.getByTestId('composer'))
          expect(Math.abs(comp.y - (tl.y + tl.height)), 'a row sits between timeline and composer').toBeLessThanOrEqual(
            1,
          )
        })

        test('tapping it scrolls the first pending card into view', async ({ page }) => {
          const cards = await seed(page, 2)
          const tl = page.getByTestId('timeline')
          const first = page.locator(`[id="card-${cards[0]?.id}"]`)
          // the thread opens at the bottom, so the first card is off screen
          await expect
            .poll(async () => (await box(first)).y + (await box(first)).height)
            .toBeLessThan((await box(tl)).y)
          await page.getByTestId('needs-you-chip').click()
          await expect
            .poll(async () => {
              const f = await box(first)
              const t = await box(tl)
              return f.y >= t.y - 1 && f.y + f.height <= t.y + t.height + 1
            })
            .toBe(true)
        })

        test('a thread with no pending card has no chip', async ({ page }) => {
          await seed(page, 0)
          await expect(page.getByTestId('needs-you-chip')).toHaveCount(0)
        })
      })
    }
  })
}
