// The black-figure icons in a real browser, fake mode (VITE_FAKE=1), the page's own CSP (the images are same-origin): the nav draws
// them on Terracotta, Settings > Appearance switches every one to Cream, a thread's settings pick Athena and the thread shows her.
// No timing asserts. Screenshots go to test-results/shots/greek-icons, and to $SHOT_DIR as well when it is set.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { expectAxeClean } from '../cards/e2e.ts'
import { closePhoneMenu, isPhoneWidth, openPhoneMenu, openThreadSettings } from '../helpers/phone.ts'
import { utilityTrigger } from '../helpers/utilityMenu.ts'

test.use({ serviceWorkers: 'block' })

async function shot(page: Page, name: string, project: string) {
  const dirs = ['test-results/shots/greek-icons', ...(process.env.SHOT_DIR ? [process.env.SHOT_DIR] : [])]
  for (const d of dirs) {
    mkdirSync(d, { recursive: true })
    await page.screenshot({ path: join(d, `${project}-${name}.png`) })
  }
}

/** The nav on screen: the sidebar on a wide screen, the open left menu on a phone. */
const nav = (page: Page) => (isPhoneWidth(page) ? page.getByTestId('phone-menu') : page.getByLabel('Sidebar'))
const navArt = (page: Page) => nav(page).locator('img[data-greek]')

async function allDrawn(page: Page) {
  // every image really loaded from the same origin (a blocked or missing file has no width)
  await expect
    .poll(() => navArt(page).evaluateAll((els) => els.every((e) => (e as HTMLImageElement).naturalWidth > 0)))
    .toBe(true)
}

test('the nav on Terracotta, Cream from Settings, then Athena picked for a thread', async ({ page }, info) => {
  const project = info.project.name
  await page.goto('/t/general')
  if (isPhoneWidth(page)) await openPhoneMenu(page)
  // on a wide screen Nyx, Report a bug and Settings' own item are in the menu behind the Settings row: open it
  else await utilityTrigger(page).hover()
  const art = navArt(page)
  await expect(art.first()).toBeVisible()
  await allDrawn(page)
  // each icon once: Needs you in the nav, the rest in the phone's menu or the sidebar's opened menu
  for (const name of ['needs', 'nyx', 'settings', 'bug']) {
    const where = name === 'needs' || isPhoneWidth(page) ? nav(page) : page.getByRole('menu')
    await expect(where.locator(`img[data-greek="${name}"]`)).toHaveCount(1)
  }
  // Schedules wears an hourglass on the same tile (the phone's own checks are in phone/schedules-hourglass.spec.ts)
  if (!isPhoneWidth(page)) await expect(nav(page).locator('[data-glyph="hourglass"]')).toHaveCount(1)
  // Search and New thread: a plain magnifying glass and plus on the tile
  for (const glyph of ['search', 'plus']) await expect(nav(page).locator(`[data-glyph="${glyph}"]`)).toHaveCount(1)
  await expect(nav(page).locator('img[data-greek][data-tile="cream"]')).toHaveCount(0)
  await expect(nav(page).locator('img[data-greek="needs"]')).toHaveAttribute('src', /needs-terracotta-28\.png$/)
  await shot(page, 'nav-terracotta', project)
  await expectAxeClean(page)

  // Cream: every Greek icon changes at once
  await page.goto('/settings/appearance')
  await expect(page.getByRole('radiogroup', { name: 'Icon tiles' })).toBeVisible()
  await page.getByRole('radiogroup', { name: 'Icon tiles' }).scrollIntoViewIfNeeded()
  await shot(page, 'tile-setting-terracotta', project)
  await page.getByRole('radio', { name: 'Cream' }).click()
  await expect(page.getByRole('radio', { name: 'Cream' })).toHaveAttribute('aria-checked', 'true')
  await shot(page, 'tile-setting-cream', project)
  // the choice is kept on this device: it is still Cream after a reload, on the thread page
  await page.goto('/t/general')
  if (isPhoneWidth(page)) await openPhoneMenu(page)
  await expect(nav(page).locator('img[data-greek][data-tile="terracotta"]')).toHaveCount(0)
  await expect(nav(page).locator('img[data-greek="settings"]')).toHaveAttribute('srcset', /settings-cream-96\.png 96w$/)
  await allDrawn(page)
  await shot(page, 'nav-cream', project)

  // a thread's settings: pick Athena, Save, the thread wears her
  await openThreadSettings(page)
  const sheet = page.getByTestId('thread-settings')
  await expect(sheet).toBeVisible()
  await expect(sheet.getByTestId('greek-pick-athena').locator('img')).toHaveAttribute('src', /athena-cream-56\.png$/)
  await sheet.getByTestId('greek-pick-athena').click()
  await expect(sheet.getByTestId('greek-pick-athena')).toHaveAttribute('aria-pressed', 'true')
  await sheet.getByTestId('greek-pick-athena').scrollIntoViewIfNeeded()
  await shot(page, 'picker', project)
  await sheet.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByTestId('thread-overview').locator('img[data-greek="athena"]').first()).toBeVisible() // the page header wears it
  await page.getByRole('button', { name: 'Open chat' }).click()
  if (isPhoneWidth(page)) {
    // the slim phone header carries no thread icon (as before): the thread wears it in the menu's list
    await openPhoneMenu(page)
    await expect(page.getByTestId('phone-menu').locator('img[data-greek="athena"][data-tile="cream"]')).toBeVisible()
    await closePhoneMenu(page)
  } else {
    await expect(page.getByRole('main').locator('img[data-greek="athena"][data-tile="cream"]').first()).toBeVisible()
    await expect(page.getByLabel('Sidebar').locator('img[data-greek="athena"]')).toBeVisible()
  }
  await shot(page, 'thread-header-icon', project)
  await expectAxeClean(page)
})
