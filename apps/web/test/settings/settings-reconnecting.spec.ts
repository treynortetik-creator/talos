// Settings while this device's connection is down (fake mode, phone and desktop). A switch tapped as the socket dropped used
// to look like a tap that did nothing: the refusal was written at the bottom of the section, off-screen on a phone. Now the
// note is under the switch, in plain words, and while the connection comes back the controls are greyed and say why.
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { DROPPED_MAYBE_CHANGED, OFFLINE_NOT_CHANGED } from '../../src/features/threads/manage/useThreadPatch.ts'

test.use({ bypassCSP: true, serviceWorkers: 'block' })
const SHOTS = process.env.SHOT_DIR
type Talos = {
  failNextPatchWith: (code: string, message?: string, how?: 'not_sent' | 'no_answer') => void
  setConnection: (state: 'connecting' | 'online' | 'offline' | 'unreachable') => void
  setMacOnline: (on: boolean) => void
  emit: (type: string, fields: Record<string, unknown>) => void
}
const talos = (page: Page, f: (t: Talos) => void) => page.evaluate(`(${f.toString()})(window.__talos)`)
const master = (page: Page) => page.getByRole('switch', { name: 'Chat notifications' })

async function open(page: Page, section: string) {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(`/settings/${section}`)
  await page.waitForFunction(() => Boolean((window as unknown as { __talos?: unknown }).__talos))
}

test.beforeEach(async ({ page }, info) => {
  if (info.title.startsWith('[')) return // the cross-section tests open their own section
  await open(page, 'notifications')
  await expect(master(page)).toBeEnabled()
})

/** The note is the next thing under the switch's row, and in view: not at the end of the section. */
async function noteUnderSwitch(page: Page, text: string) {
  const note = page.getByTestId('notifications-note')
  await expect(note).toHaveText(text)
  await expect(note).toBeInViewport()
  const sw = await master(page).boundingBox()
  const box = await note.boundingBox()
  if (!sw || !box) throw new Error('no layout')
  expect(box.y).toBeGreaterThan(sw.y)
  expect(box.y - (sw.y + sw.height)).toBeLessThan(48)
}

test('a switch refused because the change never left the phone stays put and says so under itself', async ({
  page,
}, info) => {
  const before = await master(page).getAttribute('aria-checked')
  await talos(page, (t) => t.failNextPatchWith('internal', "You're offline.", 'not_sent'))
  await master(page).click()
  await noteUnderSwitch(page, OFFLINE_NOT_CHANGED)
  await expect(master(page)).toHaveAttribute('aria-checked', before ?? 'true')
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${info.project.name}-note-under-switch.png`) })
  }
  // the next tap that goes through clears it
  await master(page).click()
  await expect(page.getByTestId('notifications-note')).toHaveCount(0)
  await expect(master(page)).not.toHaveAttribute('aria-checked', before ?? 'true')
})

test('a change the dropped connection lost the answer to says it may still apply, not that nothing changed', async ({
  page,
}) => {
  await talos(page, (t) => t.failNextPatchWith('internal', 'Connection lost', 'no_answer'))
  await master(page).click()
  await noteUnderSwitch(page, DROPPED_MAYBE_CHANGED)
})

test('while the connection comes back the controls are greyed and say why; they come back with it', async ({
  page,
}, info) => {
  await talos(page, (t) => t.setConnection('connecting'))
  await expect(page.getByTestId('settings-not-connected')).toBeVisible()
  await expect(master(page)).toBeDisabled()
  await expect(page.locator('#names')).toBeDisabled()
  // and looks it: a switch that can't work must not look like one that can
  await expect(master(page)).toHaveCSS('opacity', '0.5')
  // it is this device reconnecting, not the Mac offline: no Mac wording
  await expect(body(page).getByText(/Mac is offline/)).toHaveCount(0)
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true })
    await page.screenshot({ path: join(SHOTS, `${info.project.name}-greyed-reconnecting.png`) })
  }
  await talos(page, (t) => t.setConnection('online'))
  await expect(page.getByTestId('settings-not-connected')).toHaveCount(0)
  await expect(master(page)).toBeEnabled()
  await expect(master(page)).toHaveCSS('opacity', '1')
  await expect(page.locator('#names')).toBeEnabled()
  const was = await master(page).getAttribute('aria-checked')
  await master(page).click() // and a tap works again: the switch moves once the change is saved
  await expect(master(page)).not.toHaveAttribute('aria-checked', was ?? '')
  await expect(page.getByTestId('notifications-note')).toHaveCount(0)
})

const body = (page: Page) => page.getByTestId('settings-body')
