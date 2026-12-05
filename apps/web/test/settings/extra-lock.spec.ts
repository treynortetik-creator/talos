// Settings > Account in a real browser (fake mode): the experimental extra lock is there with its limits in view, off by default,
// a tap turns it on and back, and the page does not scroll sideways at phone width.
import { expect, test } from '@playwright/test'

test.use({ serviceWorkers: 'block' })

test('Account page: the experimental extra lock', async ({ page }, info) => {
  await page.goto('/settings/account')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  const lock = page.getByTestId('dev-row-os_sandbox')
  await lock.scrollIntoViewIfNeeded()
  await expect(lock).toBeVisible()
  await expect(lock).toContainText('(experimental)')
  await expect(lock).toContainText("Experimental. It doesn't stop everything:")
  await expect(lock).toContainText('claude mcp add')
  await expect(lock.getByRole('switch')).toHaveAttribute('aria-checked', 'false')
  await lock.getByRole('switch').click()
  await expect(lock.getByRole('switch')).toHaveAttribute('aria-checked', 'true')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await lock.getByRole('switch').click()
  await expect(lock.getByRole('switch')).toHaveAttribute('aria-checked', 'false')

  // the switch slides to its new place: let it settle so the picture matches the state
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'))
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(null)))))
  await page.screenshot({ path: info.outputPath(`extra-lock-${info.project.name}.png`), fullPage: true })

  // Developer no longer has it
  await page.goto('/settings/developer')
  await expect(page.getByTestId('developer')).toBeVisible()
  await expect(page.getByTestId('dev-row-os_sandbox')).toHaveCount(0)
})
