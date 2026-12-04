// "Slash commands work from every screen", in a real browser (iphone, pixel, desktop; fake mode): "/comp" lists exactly the two
// names that hold it, Tab completes the first into the box, Enter runs it, the fake Mac records the run (window.__talos.sent),
// and the one result row shows in the thread. The mod is offline, so /compact is typed into the session.
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'

// The page-motion helpers inject a <style> (test-only CSS); the service worker's CSP would refuse it (see session.spec.ts).
test.use({ bypassCSP: true })

type Sent = Array<Record<string, unknown>>
const controls = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __talos: { sent: Sent } }).__talos.sent.filter((f) => f.type === 'session.control'),
  )

const SHARED = join(homedir(), 'Talos-shared', 'specs', 'slash-commands-shots')
async function shoot(page: Page, name: string, outputPath: (n: string) => string) {
  await page.addStyleTag({ content: '*,*::before,*::after{transition:none!important;animation:none!important}' })
  const file = await page.screenshot({ path: outputPath(`${name}.png`) })
  mkdirSync(SHARED, { recursive: true })
  await page.screenshot({ path: join(SHARED, `${name}.png`) })
  return file
}

test('"/comp" lists two rows, Tab completes /compact, Enter runs it, the result row shows', async ({
  page,
  isMobile,
}, info) => {
  test.skip(isMobile, 'Tab and Enter are hardware-keyboard keys; the phone taps a row (next test)')
  await page.goto('/t/general?fake_mod=offline')
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  const box = page.getByLabel('Message', { exact: true })
  await box.fill('/comp')
  const rows = page.getByTestId('slash-option')
  await expect(rows).toHaveCount(2)
  await expect(rows.nth(0)).toHaveAttribute('data-name', 'compact')
  await expect(rows.nth(1)).toHaveAttribute('data-name', 'autocompact')
  await expect(rows.first().getByTestId('slash-badge')).toHaveText('Typed into the session')
  await shoot(page, `picker-${info.project.name}`, (n) => info.outputPath(n))
  await box.press('Tab')
  await expect(box).toHaveValue('/compact ')
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await box.press('Enter')
  await expect.poll(async () => (await controls(page)).length).toBe(1)
  expect((await controls(page))[0]).toMatchObject({ action: 'type_command', command: 'compact', source: 'builtin' })
  await expect(page.getByText('/compact ran in the session: Done.')).toBeVisible()
})

test('the phone taps the row: the same run, and the same badge', async ({ page, isMobile }, info) => {
  test.skip(!isMobile, 'the tap path is the phone projects')
  await page.goto('/t/general?fake_mod=offline')
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  await page.getByLabel('Message', { exact: true }).fill('/comp')
  const rows = page.getByTestId('slash-option')
  await expect(rows).toHaveCount(2)
  await expect(rows.first().getByTestId('slash-badge')).toHaveText('Typed into the session')
  await shoot(page, `picker-${info.project.name}`, (n) => info.outputPath(n))
  await rows.first().click()
  await expect.poll(async () => (await controls(page)).length).toBe(1)
  expect((await controls(page))[0]).toMatchObject({ action: 'type_command', command: 'compact' })
  await expect(page.getByText('/compact ran in the session: Done.')).toBeVisible()
})

test('with the mod online /compact still runs here', async ({ page }) => {
  await page.goto('/t/general')
  await expect(page.getByTestId('thread-screen')).toBeVisible()
  await page.getByLabel('Message', { exact: true }).fill('/comp')
  const row = page.getByTestId('slash-option').first()
  await expect(row.getByTestId('slash-badge')).toHaveText('Runs here')
  await row.click()
  await expect.poll(async () => (await controls(page)).length).toBe(1)
  expect((await controls(page))[0]).toMatchObject({ action: 'compact' })
})
