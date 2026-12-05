import { expect, test } from '@playwright/test'
import { isPhoneWidth, threadSwitcher } from './helpers/phone.ts'
import { utilityItem } from './helpers/utilityMenu.ts'

// VITE_FAKE=1 (the in-memory client): what WP4 and WP7 build against must keep working.
test('fake mode boots into the shell with seeded threads', async ({ page }) => {
  await page.goto('/t/general')
  await expect(
    isPhoneWidth(page) ? page.getByTestId('phone-header') : page.getByRole('complementary', { name: 'Sidebar' }),
  ).toBeVisible()
  await expect(page.getByTestId('msg-agent').getByText('Hi. I am a fake agent.')).toBeVisible()
  await page.getByLabel('Message', { exact: true }).fill('ping')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByTestId('msg-agent').getByText('echo: ping')).toBeVisible()
})

test('fake mode: thread list and the thread number chord', async ({ page }) => {
  // Ctrl/Cmd+N opens the Nth thread as the sidebar numbers them: the Inbox has its own row and no number (W17,
  // docs/audits/2026-11-10-bughunt-web.md #17), so in the seed (General, Inbox) General is Ctrl+1 and there is no Ctrl+2.
  await page.goto('/t/inbox')
  // the chord resolves against the loaded thread list and is a silent no-op until it arrives, so wait for the tabs
  // themselves (the real precondition), not just the empty tab bar.
  const phone = isPhoneWidth(page)
  let tabs = await threadSwitcher(page)
  // the Inbox is a row of the phone's menu list, and an item of the sidebar's menu on a computer
  const inbox = phone ? tabs.locator('a[href="/t/inbox"]') : await utilityItem(page, /^Inbox/)
  await expect(inbox).toHaveAttribute('aria-current', 'page')
  await expect(tabs.locator('a[href="/t/general"]')).toBeVisible()
  if (phone) await page.keyboard.press('Escape')
  await page.keyboard.press('ControlOrMeta+1')
  await expect(page).toHaveURL(/\/t\/general$/)
  tabs = await threadSwitcher(page)
  await expect(tabs.locator('a[href="/t/general"]')).toHaveAttribute('aria-current', 'page')
})

test('fake mode: settings sections, appearance switch', async ({ page }) => {
  await page.goto('/settings/appearance')
  await page.getByRole('radio', { name: 'Dark' }).click()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await page.getByRole('radio', { name: 'System' }).click()
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', /.+/)
})
