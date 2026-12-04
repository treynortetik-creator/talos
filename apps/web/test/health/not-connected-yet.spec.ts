// A window whose Mac has never connected to the server shows "Not connected yet" and the one step, not an empty chat.
// A Mac that connected before and is away now keeps the offline banner and the normal screen.
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'

type Store = { store: { setState: (f: (s: never) => never) => void } }

async function setPresence(page: Page, presence: Record<string, unknown>) {
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await page.evaluate((p) => {
    const c = (window as unknown as { __talos: Store }).__talos
    c.store.setState(
      (s: never) => ({ ...(s as object), presence: { ...(s as { presence: object }).presence, ...p } }) as never,
    )
  }, presence)
}

for (const path of ['/', '/threads', '/t/general']) {
  test(`never connected: ${path} says Not connected yet, with the step, instead of an empty chat`, async ({ page }) => {
    await page.goto(path)
    await setPresence(page, { bridge_online: false, last_seen: null, features: [] })
    const card = page.getByTestId('not-connected-yet')
    await expect(card).toBeVisible()
    await expect(card.getByRole('heading', { name: 'Not connected yet' })).toBeVisible()
    await expect(card).toContainText('on your computer')
    await expect(card).toContainText('open Talos and start it')
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText(/Terminal|talos-app|relay|bridge/)
    await expectAxeClean(page)
    // it follows the Mac: once the Mac connects, the normal screen is back
    await setPresence(page, { bridge_online: true, last_seen: '2026-10-28T15:00:00.000Z' })
    await expect(card).toHaveCount(0)
  })
}

test('a Mac heard before and away now: the normal screen with the offline banner, not Not connected yet', async ({
  page,
}) => {
  await page.goto('/t/general')
  await setPresence(page, { bridge_online: false, last_seen: '2026-10-28T14:59:00.000Z' })
  await expect(page.getByTestId('mac-banner')).toBeVisible()
  await expect(page.getByTestId('not-connected-yet')).toHaveCount(0)
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toBeVisible()
})

test('Settings stays reachable while never connected', async ({ page }) => {
  await page.goto('/settings')
  await setPresence(page, { bridge_online: false, last_seen: null })
  await expect(page.getByTestId('not-connected-yet')).toHaveCount(0)
  // and the Mac banner there says Not connected yet, never "probably asleep"
  await expect(page.getByText(/^Not connected yet/).first()).toBeVisible()
  await expect(page.locator('body')).not.toContainText('probably asleep')
})

test.describe('inside the Mac app window', () => {
  test.use({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 TalosDesktop/1' })
  test('a fresh install that has heard no Mac features still gets the Mac step', async ({ page }) => {
    await page.addInitScript(() => {
      ;(window as unknown as { webkit: unknown }).webkit = { messageHandlers: { talos: { postMessage() {} } } }
    })
    await page.goto('/t/general')
    await setPresence(page, { bridge_online: false, last_seen: null, features: [] })
    const card = page.getByTestId('not-connected-yet')
    await expect(card).toContainText('Talos on your Mac')
    await expect(card).toContainText('Start your agent')
    await expect(card).not.toContainText('On your computer')
  })
})
