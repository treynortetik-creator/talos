// Open the chat's report action from its header menu on a phone or the composer on desktop.
import { expect, type Locator, type Page } from '@playwright/test'
import { isPhoneWidth, openPhoneMenu } from '../helpers/phone.ts'

export const bugMenuItem = (page: Page): Locator => page.getByTestId('menu-report-bug')

/** Open the menu and return its report action so callers can check or time the tap. */
export async function openBugMenu(page: Page): Promise<Locator> {
  if (isPhoneWidth(page)) await openPhoneMenu(page)
  else await page.getByTestId('composer').getByRole('button', { name: 'Attach' }).click()
  const item = bugMenuItem(page)
  await expect(item).toBeVisible()
  return item
}

export async function openBugReport(page: Page): Promise<void> {
  await (await openBugMenu(page)).click()
}
