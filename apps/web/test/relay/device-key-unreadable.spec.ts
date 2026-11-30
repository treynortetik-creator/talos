// A paired iPhone app whose saved key reads back as `null` (what WebKit answers when it cannot unwrap the key) must not
// open on the pairing screen: it says so, keeps the key, and opens once the key reads again. Real IndexedDB, real key.
import type { Page } from '@playwright/test'
import { t } from '@talos-app/testkit'
import { expect, test } from '../helpers/fixtures.ts'
import { waitUntil } from '../helpers/util.ts'

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
test.use({ userAgent: IPHONE_UA })

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const plugin = () => new Proxy({}, { get: () => async () => {} })
    ;(window as unknown as Record<string, unknown>).Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { Haptics: plugin(), TalosAudio: plugin() },
    }
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (query) {
      const req = get.call(this, query)
      if (this.name === 'keys' && localStorage.getItem('test-key-unreadable') === '1')
        Object.defineProperty(req, 'result', { get: () => null })
      return req
    }
  })
})

const unreadable = (page: Page, on: boolean) =>
  page.evaluate((v) => localStorage.setItem('test-key-unreadable', v), on ? '1' : '0')
const nav = (page: Page) =>
  page.getByRole('navigation', { name: 'Main' }).or(page.getByRole('complementary', { name: 'Sidebar' }))
const PAIRING = 'Set up Talos on this device'

test('a key that cannot be read for a moment never shows pairing', async ({ page, harness }, info) => {
  test.setTimeout(t(90_000))
  const { link } = harness.armEnroll()
  await page.goto(link)
  await page.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(page.getByTestId('fingerprint')).toBeVisible()
  await waitUntil(() => harness.devices.size === 1, 'device registered')
  const [deviceId] = [...harness.devices.keys()]
  if (!deviceId) throw new Error('no device')
  harness.pinDevice(deviceId, true)
  await expect(nav(page)).toBeVisible({ timeout: t(8000) })

  await unreadable(page, true)
  await page.goto('/')
  const told = page.getByRole('heading', { name: "Talos can't read this device's key" })
  await expect(told.or(page.getByRole('heading', { name: PAIRING }))).toBeVisible({ timeout: t(15_000) })
  await page.screenshot({ path: info.outputPath('unreadable.png') })
  await expect(told).toBeVisible()
  await expect(page.getByRole('button', { name: 'Try again' })).toBeFocused()
  await expect(page.getByRole('button', { name: 'Pair this device again' })).toBeVisible()

  await unreadable(page, false)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(nav(page)).toBeVisible({ timeout: t(8000) })
  expect(harness.devices.size).toBe(1) // the same key: nothing was replaced
  await page.screenshot({ path: info.outputPath('recovered.png') })

  // left on the pairing screen (a page loaded again there): it leaves by itself, this device being paired
  await page.goto('/enroll')
  await expect(nav(page)).toBeVisible({ timeout: t(8000) })
})
