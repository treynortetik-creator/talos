import { t } from '@talos-app/testkit'
import { expect, test, virtualAuthenticator } from '../harness/fixtures.ts'

test('opening a fresh link during the pairing success screen keeps the new link open', async ({
  stack,
  page,
  context,
}, info) => {
  await stack.startBridge()
  await virtualAuthenticator(context, page)
  const first = stack.cli(['enroll', '--label', 'test browser'])
  const [link] = await first.waitFor(/https?:\/\/\S+\/enroll#\S+/)
  await page.goto(link)
  await page.getByRole('button', { name: 'Continue with passkey' }).click()
  await expect(page.getByTestId('fingerprint')).toBeVisible()
  await first.waitFor(/\[[^\]\r\n]+\]\? \[y\/N\]/)
  await page.waitForTimeout(t(600))
  first.write('y\n')
  expect(await first.done()).toBe(0)
  const second = stack.cli(['enroll', '--label', 'replacement'])
  const [replacement] = await second.waitFor(/https?:\/\/\S+\/enroll#\S+/)
  await expect(page.getByRole('heading', { name: 'This device is ready' })).toBeVisible()
  await page.goto(replacement)
  const continueButton = page.getByRole('button', { name: 'Continue with passkey' })
  await expect(continueButton).toBeVisible()
  // timing-ok: the wait must outlast the 1500 ms redirect the old pairing scheduled; that delay is the behaviour under test
  await page.waitForTimeout(2000)
  await page.screenshot({ path: info.outputPath('replacement-after-first-pair.png') })
  expect(new URL(page.url()).pathname).toBe('/enroll')
  await expect(continueButton).toBeVisible()
})
