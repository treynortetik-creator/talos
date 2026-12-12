import { expect } from '@playwright/test'
import { bugMenuItem, openBugMenu } from '../bugreport/open.ts'
import { test } from '../helpers/ios-readback.ts'

test.use({ bypassCSP: true })

for (const { name, viewport } of [
  { name: 'default phone', viewport: null },
  { name: '320 px phone', viewport: { width: 320, height: 568 } },
]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`Report a bug opens from the ${name} menu in ${colorScheme} mode`, async ({ page }, info) => {
      test.skip(viewport === null && info.project.name !== 'iphone', 'uses the iPhone device project viewport')
      if (viewport) await page.setViewportSize(viewport)
      await page.emulateMedia({ colorScheme })
      const opener = page.getByRole('button', { name: 'Open menu' })
      const menu = page.getByTestId('phone-menu')
      const report = bugMenuItem(page)
      const composer = page.getByTestId('composer')
      const attach = composer.getByRole('button', { name: 'Attach' })
      const timeline = page.getByTestId('timeline')

      await page.goto('/t/general')
      await expect(composer).toBeVisible()
      const initialHeight = (await composer.boundingBox())?.height ?? 0
      const initialTimelineHeight = (await timeline.boundingBox())?.height ?? 0
      await expect(page.getByTestId('jump-to-latest')).toHaveCount(0)
      await expect(report).toHaveCount(0)
      await expect(timeline).toHaveCSS('padding-bottom', '16px')

      // Both legacy placements leave the chat alone and keep one report action in the phone menu.
      for (const placement of ['a', 'b']) {
        await page.goto(`/t/general?bugbtn=${placement}`)
        await expect(composer).toBeVisible()
        await expect(page.getByTestId('thread-screen').getByTestId('bug-button')).toHaveCount(0)
        expect(Math.abs(((await composer.boundingBox())?.height ?? 0) - initialHeight)).toBeLessThanOrEqual(1)
        expect(Math.abs(((await timeline.boundingBox())?.height ?? 0) - initialTimelineHeight)).toBeLessThanOrEqual(1)
        await expect(attach).toBeVisible()
        expect(
          await attach.evaluate((button) => {
            const { x, y, width, height } = button.getBoundingClientRect()
            return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
          }),
          'nothing covers +',
        ).toBe(true)
        await openBugMenu(page)
        await expect(report).toHaveCount(1)
        await expect(report).toHaveAccessibleName('Report a bug')
        await expect(report).toHaveAttribute('data-no-capture', '')
        await report.click({ trial: true }) // visible, stable and receives pointer events
        await report.click()
        await expect(menu).toHaveCount(0)
        const reporter = page.getByRole('dialog', { name: 'Report a bug' })
        await expect(reporter).toBeVisible()
        await reporter.getByRole('button', { name: 'Cancel' }).click()
        await expect(opener).toBeFocused()
      }
    })
  }
}
