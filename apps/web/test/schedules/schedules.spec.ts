import { expect, type Page, test } from '@playwright/test'
import type { JwkP256T } from '@talos-app/protocol'
import { verifyOwnerFrame } from '@talos-app/protocol'
import { NOW_ISO } from './clock.ts'
import { expandGroups } from './groups.ts'
import type { VariantName } from './variants.ts'

// The page-motion helpers inject a <style> (test-only CSS). The service worker stamps the real CSP (style-src 'self') on
// precached HTML, so once it controls the page that injection is refused. bypassCSP lets the test harness inject; the app's
// CSP itself is asserted in test/relay/sw-csp.spec.ts.
test.use({ bypassCSP: true })

async function open(page: Page, route = '/schedules', o: { variant?: VariantName | null; offline?: boolean } = {}) {
  await page.clock.install({ time: new Date(NOW_ISO) })
  const q = new URLSearchParams({ route })
  const variant = o.variant === undefined ? 'healthy' : o.variant
  if (variant) q.set('variant', variant)
  if (o.offline) q.set('offline', '1')
  await page.goto(`/test/schedules/harness/index.html?${q}`)
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  // groups start shut on the organized page; these specs read the rows
  if (route === '/schedules' && variant && !o.offline) await expandGroups(page)
}
const sent = (page: Page): Promise<Array<Record<string, unknown>>> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__talos.sent)))
const jwk = (page: Page): Promise<JwkP256T> => page.evaluate(() => window.__talos.publicJwk())
test.describe('list', () => {
  test('the pause switch sends a signed schedule.control that verifies on the raw JSON', async ({ page }) => {
    await open(page)
    const sw = page.getByRole('switch', { name: 'Daily summary runs on schedule' })
    await expect(sw).toBeChecked()
    await sw.click()
    await expect(page.getByTestId('schedule-row-daily-summary')).toContainText('Paused')
    await expect.poll(async () => (await sent(page)).some((x) => x.type === 'schedule.control')).toBe(true)
    const frame = (await sent(page)).filter((f) => f.type === 'schedule.control').at(-1) as Record<string, unknown>
    expect(frame).toMatchObject({ action: 'pause', schedule_id: 'daily-summary' })
    expect(await verifyOwnerFrame(frame, await jwk(page))).toBe(true)
    expect(await verifyOwnerFrame({ ...frame, schedule_id: 'weekly-review' }, await jwk(page))).toBe(false)
    await page.getByRole('switch', { name: 'Daily summary runs on schedule' }).click()
    await expect(page.getByTestId('schedule-row-daily-summary')).toContainText('Ran')
  })
})

test.describe('create and edit', () => {
  test('a high-risk approval asks for step-up and then resolves the card', async ({ page }) => {
    await open(page, '/schedules/weekly-cleanup')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    // widen it: read-only -> full is what makes a card high-risk
    await page.getByLabel('Full permissions').check()
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const card = page.locator('[data-card-state="pending"]')
    await expect(card).toBeVisible()
    const risk = await page.evaluate(() => window.__talos.store.getState().cards.at(-1)?.risk)
    expect(risk).toBe('high')
    await card.getByRole('button', { name: /Save change/ }).click()
    await expect(
      page.locator('[data-card-state="sending"], [data-card-state="done"], [data-card-state="resolved"]').first(),
    ).toBeVisible()
    await expect.poll(async () => (await sent(page)).some((x) => x.type === 'card.resolve')).toBe(true)
    const resolve = (await sent(page)).filter((f) => f.type === 'card.resolve').at(-1)
    expect(resolve).toMatchObject({ action: 'primary' })
  })

  test('a relay-altered card shows "altered" and offers no buttons', async ({ page }) => {
    await open(page, '/schedules/daily-summary')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await page.getByLabel('Name').fill('Morning summary')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.locator('[data-card-state="pending"]')).toBeVisible()
    await page.evaluate(() => {
      const c = window.__talos
      const s = c.store.getState()
      c.store.setState({
        ...s,
        cards: s.cards.map((x, i) => (i === s.cards.length - 1 ? { ...x, body: `${x.body}\nAlso: rm -rf` } : x)),
      })
    })
    await expect(page.getByText('This card was altered in transit')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Save change' })).toHaveCount(0)
  })
})
