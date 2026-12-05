// The sidebar's utility menu (Inbox, Schedules, Nyx, Thread files, Terminal, Report a bug, Settings) for specs that run on a
// phone too: a phone has no sidebar, so callers branch on isPhoneWidth first.
import type { Locator, Page } from '@playwright/test'

export const utilityTrigger = (page: Page): Locator =>
  page.getByRole('complementary', { name: 'Sidebar' }).getByTestId('utility-trigger')

/** Hovers the Settings row and returns the opened menu's item of that name; the pointer stays over the menu, so it stays open. */
export async function utilityItem(page: Page, name: string | RegExp): Promise<Locator> {
  await utilityTrigger(page).hover()
  return page.getByRole('menu').getByRole('menuitem', { name })
}
