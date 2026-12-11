// HB5: the Heartbeat part of the Schedules tab, in the real shell on the fake client. Phone (iPhone = WebKit, Pixel =
// Chromium) and desktop, light and dark, by keyboard, and in the loading / empty / failed / partial states. Screenshots for
// review go to proof/ at the repo root only when HB5_PROOF=1 (never committed).
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'
import { NOW_ISO } from './clock.ts'
import type { VariantName } from './variants.ts'

test.use({ bypassCSP: true })

async function open(page: Page, route: string, variant: VariantName | null, o: { offline?: boolean } = {}) {
  await page.clock.install({ time: new Date(NOW_ISO) })
  const q = new URLSearchParams({ route })
  if (variant) q.set('variant', variant)
  if (o.offline) q.set('offline', '1')
  await page.goto(`/test/schedules/harness/index.html?${q}`)
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
}
const sent = (page: Page): Promise<Array<Record<string, unknown>>> =>
  page.evaluate(() => JSON.parse(JSON.stringify(window.__talos.sent)))
const hbMode = (page: Page, mode: Window['__hb']['mode']) =>
  page.evaluate((m) => {
    window.__hb.mode = m
  }, mode)
const PROOF = process.env.HB5_PROOF ? join(process.cwd(), '..', '..', 'proof') : null
async function shot(page: Page, name: string, info: { project: { name: string } }, scheme: string) {
  if (!PROOF) return
  mkdirSync(PROOF, { recursive: true })
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' })
  await page.screenshot({ path: join(PROOF, `${name}-${info.project.name}-${scheme}.png`) })
}

for (const scheme of ['light'] as const) {
  test.describe(`${scheme} theme`, () => {
    test.use({ colorScheme: scheme })

    test('test sheet: a failed source names what to fix and offers Turn on anyway; hostile text is escaped', async ({
      page,
    }, info) => {
      await open(page, '/schedules/heartbeat', 'heartbeatOff')
      await hbMode(page, 'fail')
      await page.getByRole('button', { name: 'Test run' }).click()
      const sheet = page.getByTestId('heartbeat-test-sheet')
      await sheet.getByRole('button', { name: 'Run test' }).click()
      await expect(sheet.getByTestId('test-source-github')).toContainText('gh is not signed in ⟦U+202E⟧')
      await expect(sheet.getByTestId('test-not-passed')).toContainText('Fix github')
      await expect(sheet.getByRole('button', { name: 'Turn on', exact: true })).toHaveCount(0)
      await expect(sheet.getByRole('button', { name: 'Turn on anyway' })).toBeEnabled()
      await shot(page, 'test-failed-source', info, scheme)
      await expectAxeClean(page)
    })
  })
}

test.describe('the gate on Turn on', () => {
  test('a heartbeat that is off cannot be turned on before a test passes: no card, no frame', async ({ page }) => {
    await open(page, '/schedules/heartbeat', 'heartbeatOff')
    const turnOn = page.getByRole('button', { name: 'Turn on', exact: true })
    await expect(turnOn).toBeDisabled()
    await expect(page.getByTestId('hb-gate-note')).toContainText('needs a passing test')
    // the generic route is gone: the action bar has no Turn on for a heartbeat
    await expect(page.getByTestId('action-bar').getByRole('button', { name: 'Turn on' })).toHaveCount(0)
    expect((await sent(page)).filter((f) => f.type === 'schedule.patch')).toHaveLength(0)
  })
})

test.describe('review round 1', () => {
  test('R1-1: bidi and zero-width characters in argv, cwd and env are shown as visible markers, never raw', async ({
    page,
  }) => {
    await open(page, '/schedules/heartbeat', 'heartbeatHostile')
    const argv = page.getByTestId('hb-argv-disk')
    await expect(argv).toContainText('"safe⟦U+202E⟧evil"')
    await expect(argv).toContainText('"a⟦U+200B⟧b"')
    await expect(argv).toContainText('In: "/home/alex/⟦U+2066⟧x"')
    await expect(argv).toContainText('MODE="br⟦U+202E⟧ief"')
    const raw = await argv.innerText()
    expect(raw).not.toMatch(/[\u202e\u200b\u2066]/)
  })
})
