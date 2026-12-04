// The company spend meter in a real browser (iphone, pixel, desktop), against the scripted fake session (`VITE_FAKE=1`): with a
// spend_limit reading the header chip (wide screens), the header button's spoken name (phones) and the Session panel show the company
// limit INSTEAD of the weekly figure; with none they are exactly as before. Axe in light and dark for each look.
// Screenshots: set USAGE_SHOTS_DIR to a folder and each look is saved there (the owner's review set); unset, none are taken.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'
import { sessionPanel } from '../helpers/phone.ts'

// The page-motion helpers inject a <style> (test-only CSS): see session.spec.ts for why the CSP is bypassed here.
test.use({ bypassCSP: true })

type Row = Record<string, unknown>
const SHOTS = process.env.USAGE_SHOTS_DIR

/** Patches the fake session's rate limits; `as_of` is three minutes before the page's own clock. */
const setLimits = (page: Page, rows: Row[]) =>
  page.evaluate((r: Row[]) => {
    const t = window as unknown as { __talos: { session: { patch(p: Record<string, unknown>): void } } }
    const asOf = new Date(Date.now() - 3 * 60_000).toISOString()
    t.__talos.session.patch({ rate_limits: r.map((x) => (x.kind === 'spend_limit' ? { as_of: asOf, ...x } : x)) })
  }, rows)

async function openThread(page: Page) {
  await page.goto('/t/general')
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
}
async function openSheet(page: Page) {
  await page.getByTestId('session-trigger').click()
  await expect(sessionPanel(page)).toBeVisible()
}
const phone = (page: Page) => (page.viewportSize()?.width ?? 0) < 768
async function shot(page: Page, name: string, info: { project: { name: string } }) {
  if (!SHOTS) return
  mkdirSync(SHOTS, { recursive: true })
  await page.screenshot({ path: join(SHOTS, `${name}-${info.project.name}.png`) })
}

const WEEK = { kind: 'seven_day', percent: 60 }
const looks: Array<{
  name: string
  row: Row
  words: string
  chip: string
  spoken: string
  warn: boolean
}> = [
  {
    name: 'dollars',
    row: { kind: 'spend_limit', percent: 41, used_usd: 412, limit_usd: 1000, period: 'monthly' },
    words: '$412 of $1,000 this month',
    chip: '$412 of $1,000 this month',
    spoken: 'company limit $412 of $1,000 this month',
    warn: false,
  },
  {
    name: 'percent',
    row: { kind: 'spend_limit', percent: 41 },
    words: 'Company limit: 41% used',
    chip: 'limit 41% used',
    spoken: 'company limit 41% used',
    warn: false,
  },
  {
    name: 'over',
    row: { kind: 'spend_limit', percent: 100, used_usd: 512, limit_usd: 500, period: 'monthly' },
    words: '$512 of $500 this month, over by $12',
    chip: 'over by $12',
    spoken: 'company limit $512 of $500 this month, over by $12',
    warn: true,
  },
]

for (const look of looks) {
  test(`company limit, ${look.name}: chip or spoken name, the panel, no weekly meter, axe`, async ({ page }, info) => {
    await openThread(page)
    await setLimits(page, [WEEK, look.row])
    if (phone(page)) {
      await expect(page.getByTestId('session-trigger')).toHaveAttribute(
        'aria-label',
        `Your agent: ${look.spoken}, context 31% used`,
      )
    } else {
      const chip = page.getByTestId('session-chip')
      await expect(chip).toContainText(look.chip)
      await expect(chip).not.toContainText('wk')
      await expect(chip).toContainText('ctx 31% used')
    }
    await openSheet(page)
    const panel = sessionPanel(page)
    const meter = panel.getByTestId('meter-spend')
    await expect(meter).toContainText(look.words)
    await expect(meter).toContainText(/as of \d+ min ago/)
    await expect(panel.getByTestId('meter-week')).toHaveCount(0)
    await expect(panel).not.toContainText('Weekly usage')
    await expect(meter.getByRole('progressbar')).toHaveAttribute(
      'aria-valuetext',
      new RegExp(look.words.replace(/\$/g, '\\$')),
    )
    if (look.warn) await expect(meter.getByRole('progressbar').locator('div')).toHaveClass(/bg-warn/)
    else await expect(meter.getByRole('progressbar').locator('div')).toHaveClass(/bg-accent/)
    await shot(page, look.name, info)
    await expectAxeClean(page)
  })
}

test('no spend reading: the weekly figure, the chip and the spoken name are exactly as before', async ({ page }) => {
  await openThread(page)
  if (phone(page)) {
    await expect(page.getByTestId('session-trigger')).toHaveAttribute(
      'aria-label',
      'Your agent: weekly usage 60% used, context 31% used',
    )
  } else {
    await expect(page.getByTestId('session-chip')).toContainText('wk 60% used')
  }
  await openSheet(page)
  await expect(sessionPanel(page).getByTestId('meter-week')).toContainText('60% used')
  await expect(sessionPanel(page).getByTestId('meter-spend')).toHaveCount(0)
  await expect(sessionPanel(page)).not.toContainText('Company limit')
})

test('the weekly figure comes back when the spend reading goes away', async ({ page }) => {
  await openThread(page)
  await setLimits(page, [WEEK, looks[0]?.row as Row])
  await openSheet(page)
  await expect(sessionPanel(page).getByTestId('meter-spend')).toBeVisible()
  await setLimits(page, [WEEK])
  await expect(sessionPanel(page).getByTestId('meter-week')).toContainText('60% used')
  await expect(sessionPanel(page).getByTestId('meter-spend')).toHaveCount(0)
})
