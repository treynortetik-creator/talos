// Memory > Nyx > Add Nyx to agents in a real browser (fake mode, VITE_FAKE=1) at phone width: a Mac that lists nyx-agents/1, a box
// turned on by keyboard (focus stays on it), the row saying what the Mac said, the sign-in link, a box turned off, no side scroll, no
// console errors, and axe clean in both themes. The fake Mac (lib/fakeNyxRead.ts) answers. The Mac, not this machine, runs it.
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'

test.use({ bypassCSP: true, serviceWorkers: 'block', viewport: { width: 375, height: 812 } })

const NYX = 'https://nyx.example.com/'
type State = { config?: object; presence: { features?: string[] } }
type Fake = { store: { setState: (f: (s: State) => Partial<State>) => void } }

async function open(page: Page, listed = true) {
  const errors: string[] = []
  page.on('console', (m) => m.type() === 'error' && errors.push(`console: ${m.text()}`))
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`))
  await page
    .context()
    .route('https://nyx.example.com/**', (r) =>
      r.fulfill({ status: 200, contentType: 'text/html', body: '<p>Nyx</p>' }),
    )
  await page.goto('/memory')
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
  await page.evaluate(
    ([url, on]) => {
      const t = (window as unknown as { __talos: Fake }).__talos
      t.store.setState((s) => ({
        config: { ...s.config, memory: { nyx_url: url } },
        presence: { ...s.presence, features: [...(s.presence.features ?? []), ...(on ? ['nyx-agents/1'] : [])] },
      }))
    },
    [NYX, listed] as const,
  )
  await expect(page.getByText('Connected to nyx.example.com')).toBeVisible()
  return errors
}
const noSideScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

test('a Mac that lists it: Main goes on by keyboard, says what it is, keeps focus, and goes off again', async ({
  page,
}) => {
  const errors = await open(page)
  const main = page.getByTestId('nyx-agent-main')
  await expect(main).toBeEnabled()
  await expect(main).not.toBeChecked()
  await main.focus()
  await page.keyboard.press('Space')
  await expect(main).toBeChecked()
  await expect(main).toBeFocused()
  await expect(page.getByTestId('nyx-agents')).toContainText('On: nyx_search, nyx_open')
  await expect(page.getByRole('link', { name: 'Sign in to Nyx to finish' })).toBeVisible()
  expect(await noSideScroll(page)).toBe(true)
  await expectAxeClean(page)
  await page.keyboard.press('Space')
  await expect(main).not.toBeChecked()
  await expect(main).toBeFocused()
  await expect(page.getByText(/keeps Nyx for up to 15 minutes/)).toBeVisible()
  expect(errors).toEqual([])
})

test('a Mac that does not list it: every box is off and disabled, and the line says why', async ({ page }) => {
  const errors = await open(page, false)
  for (const b of await page.getByTestId('nyx-agents').getByRole('checkbox').all()) {
    await expect(b).toBeDisabled()
    await expect(b).not.toBeChecked()
  }
  await expect(page.getByText('This needs a newer Talos on your Mac.')).toBeVisible()
  expect(await noSideScroll(page)).toBe(true)
  await expectAxeClean(page)
  expect(errors).toEqual([])
})
