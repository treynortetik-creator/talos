import { expect } from '@playwright/test'
import { bugMenuItem, openBugMenu } from '../bugreport/open.ts'
import { test } from '../helpers/ios-readback.ts'

test.use({ bypassCSP: true })

for (const colorScheme of ['light', 'dark'] as const) {
  test(`Report a problem opens from + on a 320px chat in ${colorScheme} mode`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await page.emulateMedia({ colorScheme })
    await page.goto('/t/general')
    const attach = page.getByTestId('composer').getByRole('button', { name: 'Attach' })
    const report = bugMenuItem(page)
    await expect(attach).toBeVisible()
    await expect(report).toHaveCount(0)
    await expect(page.getByTestId('thread-screen').getByTestId('bug-button')).toHaveCount(0)
    await expect(page.getByTestId('timeline')).toHaveCSS('padding-bottom', '16px')
    await openBugMenu(page)
    const actions = page.getByRole('dialog', { name: 'Composer actions' })
    await expect(actions).toHaveAttribute('data-no-capture', '')
    await report.click()
    await expect(actions).toHaveCount(0)
    const reporter = page.getByRole('dialog', { name: 'Report a bug' })
    await expect(reporter).toBeVisible()
    await reporter.getByRole('button', { name: 'Cancel' }).click()
    await expect(attach).toBeFocused()
  })
}
