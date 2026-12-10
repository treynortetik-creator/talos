import { devices } from '@playwright/test'
import { expect, test } from '../harness/fixtures.ts'

test.use({
  viewport: { width: 393, height: 852 },
  isMobile: true,
  hasTouch: true,
  userAgent: devices['iPhone 15'].userAgent,
})

test('iPhone setup explains when the browser blocks copying the link', async ({ stack, page, context }, info) => {
  await stack.startBridge()
  const [link] = await stack.cli(['enroll']).waitFor(/https?:\/\/\S+\/enroll#\S+/)
  await page.goto(link)
  const cdp = await context.newCDPSession(page)
  await cdp.send('Browser.setPermission', {
    permission: { name: 'clipboard-write' },
    setting: 'denied',
    origin: stack.origin,
    browserContextId: (await cdp.send('Target.getTargetInfo')).targetInfo.browserContextId,
  })
  expect(
    await page.evaluate(
      async () => (await navigator.permissions.query({ name: 'clipboard-write' as PermissionName })).state,
    ),
  ).toBe('denied')
  const copy = page.getByRole('button', { name: 'Copy setup link' })
  await copy.tap()
  await copy.tap()
  await page.screenshot({ path: info.outputPath('clipboard-write-denied.png') })
  await expect(page.getByRole('alert')).toContainText(/could not copy/i)
  await expect(page.getByLabel('Setup link')).toHaveValue(link)
})
