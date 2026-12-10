// The mascot is never on the phone (owner, 2026-12-08). At phone widths the main screens draw no `.mascot` at all: the thread
// (with its slim header and the composer), home and settings. Runs on the iphone and pixel projects; desktop keeps its mascot.
import { expect, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'

const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) < 768

test.describe('phone: no mascot', () => {
  test.beforeEach(({ page }) => test.skip(!isPhone(page), 'phone layout only'))

  test('the thread screen, its header and its composer have none', async ({ page }) => {
    await page.goto('/t/general')
    await expect(page.getByTestId('thread-screen')).toBeVisible()
    await expect(page.getByTestId('phone-header')).toBeVisible()
    await expect(page.locator('.mascot')).toHaveCount(0)
    await expect(page.locator('.mascot-gaze')).toHaveCount(0)
  })

  test('typing in the composer or tapping the page turns no head', async ({ page }) => {
    await page.goto('/t/general')
    const box = page.getByRole('textbox').first()
    await box.click()
    await box.pressSequentially('hello')
    await page.mouse.move(200, 300)
    await page.waitForTimeout(t(300))
    await expect(page.locator('.mascot, .mascot-gaze')).toHaveCount(0)
  })

  test('home has none', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('region', { name: 'Needs you' })).toBeVisible()
    await expect(page.locator('.mascot')).toHaveCount(0)
  })

  test('settings has none', async ({ page }) => {
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible()
    await expect(page.locator('.mascot')).toHaveCount(0)
  })
})
