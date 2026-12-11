// The Session panel on a desktop: docked beside the chat (not a modal), opened and closed by the usage chip in the far
// top-right corner or the panel's own cross, remembered per device. Commands, MCP servers and plugins are in Settings.
import { expect, type Page, test } from '@playwright/test'

test.use({ bypassCSP: true, serviceWorkers: 'block' })

const chip = (page: Page) => page.getByTestId('session-trigger')
const dock = (page: Page) => page.getByTestId('session-dock')
const closeBtn = (page: Page) => dock(page).getByRole('button', { name: 'Close agent panel' })

test.describe('docked panel', () => {
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 1024, 'the docked panel is a desktop control')

  test('closed: the usage chip is small, in the far top-right corner, and there is no rail', async ({ page }) => {
    await page.goto('/t/general')
    await expect(page.getByTestId('thread-screen')).toBeVisible()
    const vw = page.viewportSize()?.width ?? 0
    const b = await chip(page).boundingBox()
    expect(b).not.toBeNull()
    expect((b?.x ?? 0) + (b?.width ?? 0)).toBeGreaterThan(vw - 24)
    expect(b?.y ?? 99).toBeLessThan(24)
    expect(b?.height ?? 99).toBeLessThan(44) // small, out of the reading line
    await expect(chip(page)).toContainText('wk 60% used')
    await expect(dock(page)).toHaveCount(0)
    await expect(page.getByTestId('agents-rail')).toHaveCount(0)
    await expect(page.getByTestId('agents-chip')).toHaveCount(0)
  })

  test('the chip opens the panel, which stays open while typing and clicking in the chat', async ({ page }) => {
    await page.goto('/t/general')
    await chip(page).click()
    await expect(dock(page)).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0) // docked, not modal
    const box = page.getByLabel('Message', { exact: true })
    await box.click()
    await box.pressSequentially('still typing here')
    await expect(box).toHaveValue('still typing here')
    await expect(dock(page)).toBeVisible()
    await page.getByTestId('msg-agent').first().click()
    await page.keyboard.press('Escape')
    await expect(dock(page)).toBeVisible()
    await expect(box).toHaveValue('still typing here')
  })

  test('it closes on its cross or on the chip, and only those', async ({ page }) => {
    await page.goto('/t/general')
    await chip(page).click()
    await expect(dock(page)).toBeVisible()
    await closeBtn(page).click()
    await expect(dock(page)).toHaveCount(0)
    await chip(page).click()
    await expect(dock(page)).toBeVisible()
    await chip(page).click()
    await expect(dock(page)).toHaveCount(0)
  })
})
