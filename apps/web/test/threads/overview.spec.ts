// The thread Overview page in the real app (fake mode): every tab opens, it fits the width with no sideways scroll, the tab
// list works from the keyboard and scrolls sideways on a phone, Open chat goes back to the chat, an unknown thread says so,
// and each tab is axe clean in both themes.
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'
import { isPhoneWidth } from '../helpers/phone.ts'

const TABS = ['Overview', 'Instructions', 'Tools', 'Schedules', 'Memory', 'Activity', 'Settings']

async function open(page: Page, path = '/t/general/overview') {
  await page.goto(path)
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' })
}

const fits = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)

// one test per tab: seven axe passes (each in both themes) in one test outran the 30 s limit on WebKit under Linux CI
for (const name of TABS) {
  test(`header, summary and the ${name} tab fit the width; the tab is axe clean in both themes`, async ({ page }) => {
    await open(page)
    await expect(page.getByRole('heading', { level: 1, name: 'General' })).toBeVisible()
    await expect(page.getByTestId('overview-summary')).toBeVisible()
    await page.getByRole('tab', { name }).click()
    await expect(page.getByRole('tab', { name })).toHaveAttribute('data-state', 'active')
    expect(await fits(page), name).toBe(true)
    await expectAxeClean(page)
  })
}

test('the Overview tab shows the waiting card with its buttons, and the columns stack on a phone', async ({ page }) => {
  // the fake's waiting card expires on 2026-10-29: the page's clock is set to before then, so it is waiting on the owner
  await page.clock.install({ time: new Date('2026-10-28T16:00:00Z') })
  await open(page)
  const doing = page.getByTestId('overview-doing')
  await expect(doing).toBeVisible()
  await expect(doing.getByRole('button').first()).toBeVisible()
  const cols = await page.getByTestId('overview-columns').evaluate((el) => getComputedStyle(el).gridTemplateColumns)
  if (isPhoneWidth(page)) expect(cols.split(' ')).toHaveLength(1)
  else expect(cols.split(' ')).toHaveLength(2)
})

test('the tab list works from the keyboard', async ({ page }) => {
  await open(page)
  await page.getByRole('tab', { name: 'Overview' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('tab', { name: 'Instructions' })).toBeFocused()
  await page.keyboard.press('End')
  await expect(page.getByRole('tab', { name: 'Settings' })).toBeFocused()
})

test('on a phone the tab list scrolls sideways inside itself, never the page', async ({ page }) => {
  test.skip(!isPhoneWidth(page), 'phone only')
  await open(page)
  const list = page.getByRole('tablist')
  const o = await list.evaluate((el) => ({
    scrolls: el.scrollWidth > el.clientWidth,
    css: getComputedStyle(el).overflowX,
  }))
  expect(o).toEqual({ scrolls: true, css: 'auto' })
  expect(await fits(page)).toBe(true)
})

test('Open chat goes to the chat', async ({ page }) => {
  await open(page)
  await page.getByRole('button', { name: 'Open chat' }).click()
  await expect(page).toHaveURL(/\/t\/general$/)
})

// Its own test, so the unknown thread is the page's first load. A second full load in one test runs under the service worker,
// which stamps the real CSP (style-src 'self') on its precached HTML (open()'s injected <style> is refused) and on WebKit the
// navigation sometimes never commits.
test('an unknown thread says so', async ({ page }) => {
  await open(page, '/t/not_a_thread/overview')
  await expect(page.getByText('That thread is not here.')).toBeVisible()
})
