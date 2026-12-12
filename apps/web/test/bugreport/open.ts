// The one place that knows how a spec opens the bug report from a chat: the composer's + menu, then its "Report a problem"
// item. When the entry point moves, change it here and every spec follows.
import { expect, type Locator, type Page } from '@playwright/test'

/** The menu item, wherever it lives now (it is only on the page while its menu is open). */
export const bugMenuItem = (page: Page): Locator => page.getByRole('button', { name: 'Report a problem' })

/** Open the menu that holds the item, and return the item (visible), unclicked: a spec that times the tap clicks it itself. */
export async function openBugMenu(page: Page): Promise<Locator> {
  await page.getByTestId('composer').getByRole('button', { name: 'Attach' }).click()
  const item = bugMenuItem(page)
  await expect(item).toBeVisible()
  return item
}

/** Open the bug report: tap + and then the item. */
export async function openBugReport(page: Page): Promise<void> {
  await (await openBugMenu(page)).click()
}
