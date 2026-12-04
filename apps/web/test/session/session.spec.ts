// CC-C3 in a real browser (iphone, pixel, desktop): the session sheet, controls, the composer `/` picker, and the mod
// offline / absent states, against the scripted fake session (`VITE_FAKE=1`; `?fake_mod=offline|absent`).
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'
import { sessionPanel } from '../helpers/phone.ts'

// The page-motion helpers inject a <style> (test-only CSS). The service worker stamps the real CSP (style-src 'self') on
// precached HTML, so once it controls the page that injection is refused. bypassCSP lets the test harness inject; the app's
// CSP itself is asserted in test/relay/sw-csp.spec.ts.
test.use({ bypassCSP: true })

type Fake = {
  sent: Array<Record<string, unknown>>
  session: { patch(p: Record<string, unknown>): void; failNext(code: string, text: string): void }
}
const fake = <T>(page: Page, fn: (t: Fake) => T) => page.evaluate(`(${fn.toString()})(window.__talos)`) as Promise<T>
const controls = (page: Page) =>
  page.evaluate(() => (window as unknown as { __talos: Fake }).__talos.sent.filter((f) => f.type === 'session.control'))

async function openThread(page: Page, mod?: 'offline' | 'absent') {
  await page.goto(`/t/general${mod ? `?fake_mod=${mod}` : ''}`)
  await expect(page.getByTestId('thread-screen')).toBeVisible()
}
/** The usage glance without opening the sheet: the header chip on wide screens, the context ring on phones. */
async function expectUsageGlance(page: Page) {
  if ((page.viewportSize()?.width ?? 0) < 768) {
    await expect(page.getByTestId('session-trigger')).toContainText('31%')
    await expect(page.getByTestId('session-trigger')).toHaveAttribute(
      'aria-label',
      'Your agent: weekly usage 60% used, context 31% used',
    )
    return
  }
  await expect(page.getByTestId('session-chip')).toContainText('wk 60% used')
  await expect(page.getByTestId('session-chip')).toContainText('ctx 31% used')
  await expect(page.getByTestId('session-chip')).not.toContainText('5h')
}
async function openSheet(page: Page) {
  await page.getByTestId('session-trigger').click()
  await expect(sessionPanel(page)).toBeVisible()
}

test('the header chip is visible without opening the sheet and the sheet shows the two rows', async ({ page }) => {
  await openThread(page)
  await expectUsageGlance(page)
  await openSheet(page)
  const sheet = sessionPanel(page)
  await expect(sheet.getByTestId('meter-five')).toHaveCount(0)
  await expect(sheet).not.toContainText('5-hour')
  await expect(sheet.getByTestId('meter-week')).toContainText('60% used')
  await expect(sheet.getByTestId('meter-context')).toContainText('31% used')
  await expect(sheet.getByTestId('session-model')).toContainText('Opus 5.5')
  await expect(sheet).not.toContainText('$')
  await expectAxeClean(page)
})

test('Stop appears only while busy and sends the shown turn id', async ({ page }) => {
  await openThread(page)
  await openSheet(page)
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0)
  await fake(page, (t) => t.session.patch({ busy: true, turn_id: 'turn_9' }))
  await page.getByRole('button', { name: 'Stop' }).click()
  await expect(page.getByTestId('session-outcome')).toContainText('Stopped.')
  const c = await controls(page)
  expect(c).toHaveLength(1)
  expect(c[0]).toMatchObject({ action: 'stop', turn_id: 'turn_9' })
  await expect(page.getByRole('button', { name: 'Stop' })).toHaveCount(0)
})

test('model switch: re-read warning inline, tap switches; haiku answers pending, calmly', async ({ page }) => {
  await openThread(page)
  await openSheet(page)
  await page.getByRole('button', { name: /^Model/ }).click()
  await expect(page.getByTestId('model-reread')).toContainText('re-reads the whole conversation')
  await page.getByRole('radio', { name: 'Sonnet' }).click()
  await expect(page.getByTestId('session-model')).toContainText('Sonnet 5.5')
  await page.getByRole('button', { name: /^Model/ }).click()
  await page.getByRole('radio', { name: 'Haiku' }).click()
  const line = page.getByTestId('session-outcome').getByText('Waiting for confirmation at the Mac.')
  await expect(line).toBeVisible()
  await expect(line).toHaveAttribute('data-kind', 'pending')
  const c = await controls(page)
  expect(c.map((f) => (f as { args?: string }).args)).toEqual(['sonnet', 'haiku'])
})

test('effort row sets the level', async ({ page }) => {
  await openThread(page)
  await openSheet(page)
  await page.getByRole('radio', { name: 'xhigh' }).click()
  await expect(page.getByRole('radio', { name: 'xhigh' })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByTestId('session-controls').getByText('Applies from the next message')).toBeVisible()
  expect((await controls(page))[0]).toMatchObject({ command: 'effort', args: 'xhigh' })
})

test('a control failure shows the result text', async ({ page }) => {
  await openThread(page)
  await openSheet(page)
  await fake(page, (t) => t.session.failNext('model_switch_denied', 'Your hook refused this switch.'))
  await page.getByRole('button', { name: 'Compact' }).click()
  await expect(page.getByTestId('session-outcome')).toContainText('Your hook refused this switch.')
})

test('New conversation confirms in the app', async ({ page }) => {
  await openThread(page)
  await openSheet(page)
  await page.getByRole('button', { name: 'New conversation' }).click()
  expect(await controls(page)).toHaveLength(0)
  await page.getByRole('button', { name: 'Start new' }).click()
  await expect(page.getByTestId('session-outcome')).toContainText('Started a new conversation.')
})

test('picker: choosing a skill sends the ordinary message', async ({ page }) => {
  await openThread(page)
  const box = page.getByLabel('Message', { exact: true })
  await box.fill('/rel')
  await expect(page.getByRole('listbox', { name: 'Commands' })).toBeVisible()
  await page.getByRole('option', { name: /release-notes/ }).click()
  await expect(page.getByTestId('msg-agent').getByText('echo: /release-notes')).toBeVisible()
  expect(await controls(page)).toHaveLength(0)
})

test('picker: a built-in the mod does not run is typed into the session, not refused', async ({ page }) => {
  await openThread(page)
  await page.getByLabel('Message', { exact: true }).fill('/perm')
  const opt = page.getByRole('option', { name: /permissions/ })
  await expect(opt).not.toHaveAttribute('aria-disabled', 'true')
  await expect(opt).toContainText('Typed into the session')
  await opt.click()
  await expect.poll(async () => (await controls(page)).length).toBe(1)
  expect((await controls(page))[0]).toMatchObject({ action: 'type_command', command: 'permissions' })
})

test('picker: keyboard picks /compact as a control', async ({ page, isMobile }) => {
  test.skip(isMobile, 'hardware keyboard path')
  await openThread(page)
  const box = page.getByLabel('Message', { exact: true })
  await box.fill('/compa')
  await box.press('Enter')
  await expect.poll(async () => (await controls(page)).length).toBe(1)
  expect((await controls(page))[0]).toMatchObject({ action: 'compact' })
})

test('mod offline: read-only, one hint, "Mod offline"', async ({ page }) => {
  await openThread(page, 'offline')
  // Checked before the sheet opens: an open dialog hides the rest of the page from the accessibility tree.
  if ((page.viewportSize()?.width ?? 0) < 768) {
    await expect(page.getByTestId('session-trigger')).toHaveAttribute(
      'aria-label',
      /weekly usage 60% used.*not connected/,
    )
  } else {
    // The chip stays narrow: a small dot says the mod lapsed, and the words are in the button's name and tooltip.
    await expect(page.getByTestId('session-offline-dot')).toBeVisible()
    await expect(page.getByTestId('session-chip')).not.toContainText('not connected')
    await expect(page.getByTestId('session-trigger')).toHaveAccessibleName(/^Your agent: wk 60% used.*not connected/)
  }
  await openSheet(page)
  await expect(page.getByTestId('mod-offline')).toBeVisible()
  await expect(page.getByTestId('mod-hint')).toContainText(
    "Controls need the Talos mod, and it isn't loaded on your Mac yet.",
  )
  await expect(page.getByTestId('mod-hint')).not.toContainText('--plugin-dir')
  await expect(page.getByTestId('session-controls')).toHaveCount(0)
  await expectAxeClean(page)
})

test('mod absent: nothing breaks, one hint, two "No reading yet"', async ({ page }) => {
  await openThread(page, 'absent')
  await expect(page.getByTestId('session-chip')).toHaveCount(0)
  await expect(page.getByTestId('session-trigger')).toHaveAttribute('aria-label', 'Your agent')
  await openSheet(page)
  await expect(page.getByTestId('mod-hint')).toHaveCount(1)
  await expect(sessionPanel(page).getByText('No reading yet')).toHaveCount(2)
  await expect(page.getByTestId('session-controls')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByLabel('Message', { exact: true }).fill('/')
  await expect(page.getByRole('option', { name: /compact/ })).toBeVisible() // the fixed list of built-ins stands in
})

test('Settings -> Session shows the same panel', async ({ page }) => {
  await page.goto('/settings/session')
  await expect(page.getByRole('heading', { name: 'Your agent' }).first()).toBeVisible()
  await expect(page.getByTestId('meter-week')).toContainText('60% used')
  await expect(page.getByTestId('meter-five')).toHaveCount(0)
})

test('an older peer that still sends the 5-hour window: read without error, shown nowhere', async ({ page }) => {
  await openThread(page)
  await fake(page, (t) =>
    t.session.patch({
      rate_limits: [{ kind: 'five_hour', percent: 97, resets_at: new Date(Date.now() + 3_600_000).toISOString() }],
    }),
  )
  await openSheet(page)
  const sheet = sessionPanel(page)
  await expect(sheet.getByTestId('meter-week')).toContainText('No reading yet')
  await expect(sheet).not.toContainText('97%')
  await expect(sheet).not.toContainText('5-hour')
  await expect(page.getByTestId('session-trigger')).not.toHaveAttribute('aria-label', /97|5-hour/)
})

// The weekly figure is the newest reading of any session on the Mac (`as_of`, the time it was taken). An old one says how old
// beside the figure and is dimmed past 15 minutes; a fresh one says nothing. At the narrowest phone, in both themes.
for (const scheme of ['light', 'dark'] as const) {
  test(`an old weekly reading says how old, beside the figure, and dims (320 px, ${scheme})`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
    // the owner's own choice, so the stock theme paints this scheme from the first frame
    await page.addInitScript((m) => localStorage.setItem('talos-theme', m), scheme)
    await openThread(page)
    await expect(page.locator('html')).toHaveAttribute('data-theme', scheme)
    const week = (min: number) =>
      `{ kind: 'seven_day', percent: 35, resets_at: new Date(Date.now() + 3 * 86400000).toISOString(), as_of: new Date(Date.now() - ${min} * 60000).toISOString() }`
    const patch = (min: number) => page.evaluate(`window.__talos.session.patch({ rate_limits: [${week(min)}] })`)
    await patch(0)
    // by keyboard: the trigger takes focus and opens the sheet
    await page.getByTestId('session-trigger').focus()
    await page.keyboard.press('Enter')
    await expect(sessionPanel(page)).toBeVisible()
    const meter = sessionPanel(page).getByTestId('meter-week')
    await expect(meter).toContainText('35% used')
    await expect(meter).not.toContainText('as of')
    await expect(meter).not.toHaveAttribute('data-stale', 'true')
    await patch(3)
    await expect(meter).toContainText('35% used, as of 3 min ago')
    await expect(meter).not.toHaveAttribute('data-stale', 'true')
    await patch(20)
    await expect(meter).toContainText('35% used, as of 20 min ago')
    await expect(meter).toHaveAttribute('data-stale', 'true')
    await expect(meter.getByRole('progressbar')).toHaveAttribute('aria-valuetext', '35% used, as of 20 min ago')
    // it fits: nothing in the meter runs past the sheet, and the page does not scroll sideways
    const fit = await meter.evaluate((el) => {
      const box = el.getBoundingClientRect()
      const over = [...el.querySelectorAll('*')].some((c) => c.getBoundingClientRect().right > box.right + 1)
      return { over, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1 }
    })
    expect(fit).toEqual({ over: false, sideways: false })
    await expectAxeClean(page)
  })
}
