import { expect, type Page, test } from '@playwright/test'

const KEY = 'talos-sidebar-collapsed'
const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Sidebar' })
const toggle = (page: Page) => page.getByTestId('sidebar-toggle')
const width = async (page: Page) => (await sidebar(page).boundingBox())?.width ?? 0

test.describe('desktop sidebar', () => {
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 768, 'desktop only')

  test('the toggle folds it to a rail and back, and keeps focus', async ({ page }) => {
    await page.goto('/settings')
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'false')
    expect(await width(page)).toBeGreaterThan(200)
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
    await toggle(page).focus()
    await page.keyboard.press('Enter')
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true')
    expect(await width(page)).toBeLessThan(90)
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle(page)).toHaveAccessibleName('Expand sidebar')
    await expect(toggle(page)).toBeFocused()
    await page.keyboard.press('Space')
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'false')
    await expect(toggle(page)).toBeFocused()
  })

  test('the choice is remembered on this device', async ({ page }) => {
    await page.goto('/settings')
    await toggle(page).click()
    expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBe('1')
    await page.reload()
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true')
    await toggle(page).click()
    expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBeNull()
    await page.reload()
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'false')
  })

  test('storage that throws leaves it working (open by default)', async ({ page }) => {
    await page.addInitScript(() => {
      const bad = () => {
        throw new Error('blocked')
      }
      Storage.prototype.getItem = bad
      Storage.prototype.setItem = bad
    })
    await page.goto('/settings')
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'false')
    await toggle(page).click()
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true')
  })
})
