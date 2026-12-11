import { expect, type Page, test } from '@playwright/test'

// no service worker: its registration and activation can stall a WebKit page.goto on a slow runner, and nothing here needs one
test.use({ serviceWorkers: 'block', viewport: { width: 1100, height: 760 } })

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Sidebar' })
const trigger = (page: Page) => sidebar(page).getByTestId('utility-trigger')
const menu = (page: Page) => page.getByRole('menu')
const list = (page: Page) => sidebar(page).getByRole('navigation', { name: 'Primary' })

test.describe('the utility menu', () => {
  test('is closed at first, and Inbox and Schedules are not in the thread list', async ({ page }) => {
    await page.goto('/threads')
    await expect(trigger(page)).toHaveAttribute('aria-haspopup', 'menu')
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(menu(page)).toHaveCount(0)
    await expect(list(page).getByRole('link', { name: /^Inbox/ })).toHaveCount(0)
    await expect(list(page).getByRole('link', { name: /^Schedules/ })).toHaveCount(0)
  })

  test('keyboard focus opens it, the arrows walk it, and Escape closes it with focus back on the row', async ({
    page,
  }) => {
    await page.goto('/threads')
    // Keyboard focus on the row (a script's focus before any pointer use is focus-visible, so it opens). WebKit on a Mac does not Tab
    // to buttons by default, so the Tab walk onto this row is in sidebar-collapse.spec.ts (Chromium).
    await trigger(page).focus()
    await expect(trigger(page)).toBeFocused()
    await expect(menu(page)).toBeVisible()
    await page.keyboard.press('ArrowDown')
    const items = menu(page).getByRole('menuitem')
    await expect(items.first()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(items.nth(1)).toBeFocused()
    await page.keyboard.press('End')
    await expect(items.last()).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(items.first()).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(menu(page)).toHaveCount(0)
    await expect(trigger(page)).toBeFocused()
    await expect(trigger(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('a pick goes there and closes it', async ({ page }) => {
    await page.goto('/threads')
    await trigger(page).hover()
    await menu(page)
      .getByRole('menuitem', { name: /^Schedules/ })
      .click()
    await expect(page).toHaveURL(/\/schedules$/)
    await expect(menu(page)).toHaveCount(0)
    await trigger(page).hover()
    await menu(page).getByRole('menuitem', { name: 'Settings' }).click()
    await expect(page).toHaveURL(/\/settings(\/|$)/)
    await expect(menu(page)).toHaveCount(0)
  })
})
