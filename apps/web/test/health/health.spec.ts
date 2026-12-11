// WP-V1 web acceptance (docs/V2-FEATURES.md V2.5, V2.6): Settings -> Health in the fake-mode app, with GET /api/status
// answered by the test. Every row state, the bridge-offline case (a relay feature), the test button, the 30 s poll, axe.
import { expect, type Page, test } from '@playwright/test'
import type { HealthStatusT } from '@talos-app/protocol'
import { AT, statusOf } from './status.ts'

// The page-motion helpers inject a <style> (test-only CSS). The service worker stamps the real CSP (style-src 'self') on
// precached HTML, so once it controls the page that injection is refused. bypassCSP lets the test harness inject; the app's
// CSP itself is asserted in test/relay/sw-csp.spec.ts.
test.use({ bypassCSP: true })

// the PWA's service worker would sit between page.route and the page on a reload
test.use({ serviceWorkers: 'block' })

type Hits = { status: number; tests: Array<Record<string, string>> }

async function open(page: Page, body: () => HealthStatusT, opts: { testStatus?: number; macOffline?: boolean } = {}) {
  const hits: Hits = { status: 0, tests: [] }
  await page.clock.install({ time: new Date(AT) })
  await page.route('**/api/status', (r) => {
    hits.status++
    return r.fulfill({ json: body() })
  })
  await page.route('**/api/health/test', (r) => {
    hits.tests.push(r.request().headers())
    return r.fulfill({ status: opts.testStatus ?? 204 })
  })
  await page.goto('/settings/health')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  if (opts.macOffline)
    await page.evaluate(() => {
      const c = (window as unknown as { __talos: { store: { setState: (f: (s: never) => never) => void } } }).__talos
      c.store.setState(
        (s: never) =>
          ({ ...(s as object), presence: { ...(s as { presence: object }).presence, bridge_online: false } }) as never,
      )
    })
  return hits
}
const row = (page: Page, id: string) => page.getByTestId(`health-row-${id}`)

test('a healthy install: every row is ok and says so in words', async ({ page }) => {
  await open(page, () => statusOf())
  await expect(page.getByRole('heading', { name: 'Health' })).toBeVisible()
  await expect(row(page, 'relay')).toContainText('up since')
  await expect(row(page, 'relay')).toContainText('v0.4.1')
  await expect(row(page, 'relay')).toHaveAttribute('data-tone', 'ok')
  await expect(row(page, 'bridge')).toContainText('connected')
  await expect(row(page, 'bridge')).toHaveAttribute('data-tone', 'ok')
  await expect(row(page, 'mod')).toContainText('reporting')
  await expect(row(page, 'alerts')).toContainText('push on this device')
  await expect(row(page, 'alerts')).toHaveAttribute('data-tone', 'ok')
  await expect(page.getByTestId('health-note')).toHaveCount(0)
})

test('bridge offline: amber with the time, red after 12 h; the screen still works (a relay feature)', async ({
  page,
}) => {
  let down = '2026-10-29T19:00:00.000Z'
  await open(
    page,
    () =>
      statusOf({
        bridge: { online: false, last_seen: down, down_since: down },
        mac_problems: ['bridge_offline'],
        mod: { state: 'unknown', last_seen: null, expected: true },
      }),
    { macOffline: true },
  )
  await expect(row(page, 'bridge')).toContainText('offline since')
  await expect(row(page, 'bridge')).toHaveAttribute('data-tone', 'warn')
  await expect(row(page, 'relay')).toHaveAttribute('data-tone', 'ok')
  await expect(page.getByText('Needs your Mac')).toHaveCount(0)
  down = '2026-10-29T07:00:00.000Z' // 13 h before the status time
  await page.clock.fastForward(31_000)
  await expect(row(page, 'bridge')).toHaveAttribute('data-tone', 'bad')
})

test('Send test alert posts once with the CSRF header and says it went', async ({ page }) => {
  const hits = await open(page, () => statusOf())
  await page.getByRole('button', { name: 'Send test alert' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Test alert sent' })).toBeVisible()
  expect(hits.tests).toHaveLength(1)
  expect(hits.tests[0]?.['x-talos-csrf']).toBe('1')
})
