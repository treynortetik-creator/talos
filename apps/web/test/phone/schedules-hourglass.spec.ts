// The phone's Schedules entries draw the hourglass tile: the bottom bar tab and the left menu row.
// A screenshot of each goes to SHOTS_DIR when it is set (iphone project).
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { isPhoneWidth, openPhoneMenu } from '../helpers/phone.ts'

test('the bottom bar tab and the left menu row of Schedules wear the hourglass', async ({ page }, info) => {
  test.skip(!isPhoneWidth(page), 'a phone layout')
  await page.goto('/threads')
  const tab = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: /Schedules/ })
  await expect(tab.locator('[data-glyph="hourglass"]')).toHaveCount(1)
  const dir = process.env.SHOTS_DIR
  if (dir && info.project.name === 'iphone')
    await page.getByRole('navigation', { name: 'Main' }).screenshot({ path: join(dir, '5-phone-hourglass.png') })
  // a thread has no bottom bar: the left menu opens from its header
  await page.goto('/t/general')
  await openPhoneMenu(page)
  const row = page.getByTestId('phone-menu').getByRole('link', { name: /Schedules/ })
  await expect(row.locator('[data-glyph="hourglass"]')).toHaveCount(1)
  if (dir && info.project.name === 'iphone') await page.screenshot({ path: join(dir, '5-phone-hourglass-menu.png') })
})
