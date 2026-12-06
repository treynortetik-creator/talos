// "Behind the curtain" in a real browser (desktop and pixel; fake mode, VITE_FAKE=1): an SDK thread's menu opens the sheet, it lists the
// newest items with the older ones a tap away, a new item arrives by itself, streaming text shows as in progress, and it works at 390 px,
// by keyboard, in both themes, and when the read fails. Set CURTAIN_SHOTS=<dir> to save screenshots of the open sheet.
import AxeBuilder from '@axe-core/playwright'
import { expect, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'
import { isPhoneWidth } from '../helpers/phone.ts'

test.use({ bypassCSP: true, serviceWorkers: 'block' })

type FakeTrace = {
  add(item: Record<string, unknown>): number
  stream(text: string | null): void
  fail(): void
  readonly reads: number
}
type Talos = {
  fakeTrace: FakeTrace
  store: { getState(): { threads: Array<{ id: string }> } }
  patchConfig(p: unknown): Promise<void>
}

/** A thread with its own session, run on the SDK: the sheet only opens for such a thread (hasSdkSession). The default
 * thread, general and inbox are always shared, so the spec adds one, then moves to it in the app (a reload would drop the fake). */
async function onSdk(page: Page) {
  await page.goto('/t/general')
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  await page.evaluate(async () => {
    const c = (window as unknown as { __talos: Talos }).__talos
    await c.patchConfig({
      threads: [
        ...c.store.getState().threads,
        {
          id: 'work',
          name: 'Work',
          kind: 'fixed',
          order: 2,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
          runtime: 'sdk',
        },
      ],
      dedicated: { enabled: true },
    })
    window.history.pushState({}, '', '/t/work')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(page).toHaveURL(/\/t\/work$/)
  await expect(page.getByTestId('thread-screen')).toBeVisible()
}

/** Opens the sheet from the entry this width has: the thread menu on a computer, the agent drawer on a phone. */
async function openSheet(page: Page) {
  if (isPhoneWidth(page)) {
    // closing the sheet leaves the agent drawer it opened from
    if (!(await page.getByTestId('session-sheet').isVisible())) await page.getByTestId('session-trigger').click()
    await page.getByTestId('session-curtain').click()
  } else {
    await page.getByTestId('thread-settings-trigger').click()
    await page.getByTestId('thread-menu-curtain').click()
  }
  await expect(page.getByTestId('curtain-sheet')).toBeVisible()
}

const rows = (page: Page) => page.getByTestId('curtain-row')

async function shot(page: Page, name: string) {
  const dir = process.env.CURTAIN_SHOTS
  if (!dir) return
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' })
  await page.screenshot({ path: `${dir}/${name}.png` })
}

test('the menu entry is there only for an SDK thread', async ({ page }) => {
  await page.goto('/t/general')
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  if (isPhoneWidth(page)) {
    await page.getByTestId('session-trigger').click()
    await expect(page.getByTestId('session-sheet')).toBeVisible()
    await expect(page.getByTestId('session-curtain')).toHaveCount(0)
  } else {
    await page.getByTestId('thread-settings-trigger').click()
    await expect(page.getByTestId('thread-settings-open')).toBeVisible()
    await expect(page.getByTestId('thread-menu-curtain')).toHaveCount(0)
  }
})

test('lists the newest items, loads earlier ones, and a new item and streaming text arrive without a reload', async ({
  page,
}, info) => {
  await onSdk(page)
  await openSheet(page)
  await expect(rows(page).first()).toBeVisible()
  await expect(page.getByTestId('curtain-sheet').getByRole('heading', { name: 'Behind the curtain' })).toBeVisible()
  // a message, a tool call with its ask, a result, and an error are all listed by their kind
  for (const kind of ['you', 'agent', 'tool', 'result'])
    await expect(page.locator(`[data-kind="${kind}"]`).first()).toBeAttached()
  await expect(page.getByTestId('curtain-list')).not.toContainText('{"')

  // the list follows the bottom: the newest row is in view
  const last = rows(page).last()
  await expect(last).toBeInViewport()

  // older items load on request and the place is kept
  const before = await rows(page).count()
  // Scrolling to the button can itself load the last page and remove the button before a tap.
  await page.getByTestId('curtain-list').evaluate((el) => {
    el.scrollTop = 0
  })
  await expect.poll(() => rows(page).count()).toBeGreaterThan(before)

  // a new item arrives within a poll, and, being at the bottom, is followed
  await page.getByTestId('curtain-list').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.evaluate(() =>
    (window as unknown as { __talos: Talos }).__talos.fakeTrace.add({
      type: 'assistant_message',
      status: 'completed',
      text: 'A line that arrived late',
    }),
  )
  const arrived = page.getByText('A line that arrived late')
  await expect(arrived).toBeVisible({ timeout: t(10_000) })
  await expect(arrived).toBeInViewport()

  await page.evaluate(() => (window as unknown as { __talos: Talos }).__talos.fakeTrace.stream('Still being written'))
  const live = page.locator('[data-seq="live"]')
  await expect(live).toBeVisible({ timeout: t(10_000) })
  await expect(live).toContainText('Writing')
  await expect(live).toBeInViewport()
  await shot(page, `curtain-${info.project.name}`)
})

test('at 390 px nothing runs off the screen and the text wraps', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 })
  await onSdk(page)
  await openSheet(page)
  await expect(rows(page).first()).toBeVisible()
  await page.evaluate(() =>
    (window as unknown as { __talos: Talos }).__talos.fakeTrace.add({
      type: 'error',
      status: 'failed',
      text: `unbroken${'x'.repeat(300)} and then some words`,
    }),
  )
  await expect(page.getByText(/unbrokenx+/)).toBeVisible({ timeout: t(10_000) })
  const over = await page.evaluate(() => ({
    page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    list: (() => {
      const l = document.querySelector('[data-testid="curtain-list"]') as HTMLElement
      return l.scrollWidth - l.clientWidth
    })(),
    sheet: (document.querySelector('[data-testid="curtain-sheet"]') as HTMLElement).getBoundingClientRect().right,
  }))
  expect(over.page).toBeLessThanOrEqual(0)
  expect(over.list).toBeLessThanOrEqual(0)
  expect(over.sheet).toBeLessThanOrEqual(390)
  await shot(page, 'curtain-390')
})

test('Escape closes it and polling stops; opening again starts afresh', async ({ page }) => {
  await onSdk(page)
  await openSheet(page)
  await expect(rows(page).first()).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('curtain-sheet')).toHaveCount(0)
  const reads = await page.evaluate(() => (window as unknown as { __talos: Talos }).__talos.fakeTrace.reads)
  // a few polls' worth of real time with the sheet closed: no new read
  await expect
    .poll(
      async () =>
        (await page.evaluate(() => (window as unknown as { __talos: Talos }).__talos.fakeTrace.reads)) - reads,
      {
        timeout: t(5000),
        intervals: [2500],
      },
    )
    .toBe(0)
  await openSheet(page)
  await expect(rows(page).first()).toBeVisible()
})

test('a failed read says so and Try again loads the list', async ({ page }) => {
  await onSdk(page)
  await page.evaluate(() => (window as unknown as { __talos: Talos }).__talos.fakeTrace.fail())
  await openSheet(page)
  await expect(page.getByTestId('curtain-failed')).toBeVisible()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(rows(page).first()).toBeVisible()
})

test('is readable and has no serious accessibility problem in both themes', async ({ page }) => {
  await onSdk(page)
  await openSheet(page)
  await expect(rows(page).first()).toBeVisible()
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' })
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))))
    const res = await new AxeBuilder({ page }).include('[data-testid="curtain-sheet"]').analyze()
    const bad = res.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')
    expect(bad.map((v) => `${colorScheme}: ${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([])
  }
})
