// Memory > Nyx search in a real browser (fake mode, VITE_FAKE=1) at phone width: signed out, sign-in, results with the three
// labels, a page that is no longer visible, and a Nyx that does not answer (the Open Nyx link stays). The fake Mac plays Nyx
// (lib/fakeNyxRead.ts): the word "slow" times out and "gone" leads to a page that has stopped being visible.
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'

test.use({ bypassCSP: true, serviceWorkers: 'block', viewport: { width: 375, height: 812 } })

const NYX = 'https://nyx.example.com/'

type State = { config?: object; presence: { features?: string[] } }
type Fake = { store: { setState: (f: (s: State) => Partial<State>) => void } }

/** The screen with a saved Nyx address and a Mac that lists nyx-read/1. */
async function open(page: Page) {
  const errors: string[] = []
  page.on('console', (m) => m.type() === 'error' && errors.push(`console: ${m.text()}`))
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  // the sign-in tab is a made-up host: nothing leaves the test
  await page
    .context()
    .route('https://nyx.example.com/**', (r) =>
      r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Nyx</p>' }),
    )
  await page.goto('/memory')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await page.evaluate((url) => {
    const t = (window as unknown as { __talos: Fake }).__talos
    t.store.setState((s) => ({
      config: { ...s.config, memory: { nyx_url: url } },
      presence: { ...s.presence, features: [...(s.presence.features ?? []), 'nyx-read/1'] },
    }))
  }, NYX)
  await expect(page.getByText('Connected to nyx.example.com')).toBeVisible()
  return errors
}
const noSideScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

async function signIn(page: Page) {
  // the made-up browser may or may not open a tab; either way the link and the check button are there
  await page
    .context()
    .route('https://nyx.example.com/authorize**', (r) => r.fulfill({ status: 200, body: '<p>ok</p>' }))
  await page.getByRole('button', { name: 'Sign in to Nyx' }).click()
  await expect(page.getByRole('link', { name: 'Open the Nyx sign-in page' })).toBeVisible()
  await page.getByRole('button', { name: 'I have signed in' }).click()
  await expect(page.getByLabel('Search Nyx')).toBeVisible()
}
const search = async (page: Page, q: string) => {
  await page.getByLabel('Search Nyx').fill(q)
  await page.getByRole('button', { name: 'Search' }).click()
}

test('signed out: a Sign in to Nyx button, no side scroll, and the Open Nyx link stays', async ({ page }) => {
  const errors = await open(page)
  await expect(page.getByRole('button', { name: 'Sign in to Nyx' })).toBeVisible()
  await expect(page.getByLabel('Search Nyx')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Open Nyx' })).toHaveAttribute('href', NYX)
  expect(await noSideScroll(page)).toBe(true)
  await expectAxeClean(page)
  expect(errors).toEqual([])
})

test('signed in: results are marked Mine, the team name and Company, and a page opens', async ({ page }) => {
  const errors = await open(page)
  await signIn(page)
  await search(page, 'juniper')
  const rows = page.getByRole('list', { name: 'Nyx results' }).getByRole('listitem')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0).getByTestId('nyx-label')).toHaveText('Mine')
  await expect(rows.nth(1).getByTestId('nyx-label')).toHaveText('Atlas')
  await expect(rows.nth(2).getByTestId('nyx-label')).toHaveText('Company')
  expect(await noSideScroll(page)).toBe(true)
  await expectAxeClean(page)
  await page.getByRole('button', { name: 'Open Juniper team plan' }).click()
  await expect(page.getByText('Minutes of the planning call.')).toBeVisible()
  await page.getByRole('button', { name: 'Back to results' }).click()
  await expect(rows.first()).toBeVisible()
  expect(errors).toEqual([])
})

test('a page that is no longer visible says so', async ({ page }) => {
  await open(page)
  await signIn(page)
  await search(page, 'gone')
  await page.getByRole('button', { name: 'Open Retired policy' }).click()
  await expect(page.getByText('This page is no longer available to you.')).toBeVisible()
  expect(await noSideScroll(page)).toBe(true)
})

test('a Nyx that does not answer says so, offers Try again, and keeps the Open Nyx link', async ({ page }) => {
  await open(page)
  await signIn(page)
  await search(page, 'slow')
  await expect(page.getByRole('alert')).toContainText('did not answer in time')
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open Nyx' })).toHaveAttribute('href', NYX)
  expect(await noSideScroll(page)).toBe(true)
  await expectAxeClean(page)
})
