// A short phone (375 x 667): every Settings section, About and Help included, can be brought on screen and tapped by scrolling.
// Only a container a person can scroll counts (overflow auto or scroll that really overflows); a clipped box (overflow hidden)
// does not, even though a script could move it. Mobile WebKit has no mouse wheel, so the scroll is a scrollBy on that container.
import { expect, type Page, test } from '@playwright/test'

test.use({ viewport: { width: 375, height: 667 }, bypassCSP: true })

/** True when the link's centre is inside the viewport and is what a tap there would hit. */
async function tappable(page: Page, name: string) {
  return page.getByRole('link', { name, exact: true }).evaluate((el) => {
    const r = el.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    if (y < 0 || y > window.innerHeight || x < 0 || x > window.innerWidth) return false
    const hit = document.elementFromPoint(x, y)
    return hit !== null && el.contains(hit)
  })
}

/** Scroll the nearest user-scrollable ancestor of the link by 300px; nothing happens when there is none. */
async function scrollOnce(page: Page, name: string) {
  await page.getByRole('link', { name, exact: true }).evaluate(async (el) => {
    for (let e = el.parentElement; e; e = e.parentElement) {
      const oy = getComputedStyle(e).overflowY
      if ((oy === 'auto' || oy === 'scroll') && e.scrollHeight > e.clientHeight + 1) {
        e.scrollBy(0, 300)
        break
      }
    }
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  })
}

test('About and Help can be reached on the phone Settings list', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible()
  for (const name of ['About', 'Help']) {
    for (let i = 0; i < 12 && !(await tappable(page, name)); i++) {
      await scrollOnce(page, name)
    }
    expect(await tappable(page, name), `${name} is on screen and tappable after scrolling`).toBe(true)
  }
})
