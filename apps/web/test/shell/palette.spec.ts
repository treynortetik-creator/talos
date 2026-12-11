import { expect, type Page, test } from '@playwright/test'
import { t } from '@talos-app/testkit'
import { openPalette } from '../helpers/keys.ts'

const palette = (page: Page) => page.getByRole('dialog', { name: 'Command palette' })
const box = (page: Page) => page.getByRole('combobox')

test.describe('desktop', () => {
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 768, 'desktop only')

  test('Ctrl+K opens it, the keyboard alone reaches a thread, and Esc puts focus back', async ({ page }) => {
    await page.goto('/threads')
    const before = page.getByTestId('sidebar-toggle')
    await before.focus()
    await openPalette(page)
    await expect(box(page)).toBeFocused()
    await expect(page.getByRole('option').first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(palette(page)).toBeHidden()
    await expect(before).toBeFocused()
    await page.keyboard.press('ControlOrMeta+k')
    await box(page).fill('settings')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/settings/)
    await expect(palette(page)).toBeHidden()
  })

  test('it always closes: Esc (text first, then the box), a click outside, and the Close button', async ({ page }) => {
    await page.goto('/threads')
    await openPalette(page)
    await box(page).fill('sett')
    await page.keyboard.press('Escape')
    await expect(palette(page)).toBeVisible()
    await expect(box(page)).toHaveValue('')
    await page.keyboard.press('Escape')
    await expect(palette(page)).toBeHidden()

    await openPalette(page)
    // Radix arms its outside-click listener one task after the dialog mounts; on a busy page (a loaded machine)
    // a click in that first moment is too early for it. A person never clicks that fast: retry the click until it closes.
    await expect(async () => {
      await page.mouse.click(4, 4)
      await expect(palette(page)).toBeHidden({ timeout: t(500) })
    }).toPass({ timeout: t(5000) })

    await openPalette(page)
    await palette(page).getByRole('button', { name: 'Close' }).click()
    await expect(palette(page)).toBeHidden()
  })

  test('a plain word then Enter searches; it never sends a / command', async ({ page }) => {
    await page.goto('/t/general')
    await openPalette(page)
    await box(page).fill('deploy')
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/search\?q=deploy/)
  })
})
