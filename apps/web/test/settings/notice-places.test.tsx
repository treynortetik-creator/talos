// Notices from the Mac send people to a Settings page by name (#2345). Each name must be one the page itself shows, so this walks
// the real SettingsScreen the way the notice says: the heading in the list, the panel under it, then the title inside the panel.
import { ALWAYS_ALLOW_FEATURE, SETTINGS_PLACES } from '@talos-app/protocol'
import { cleanup, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function open() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/devices') ? [] : statusOf()),
      text: async () => '',
    })),
  )
  const client = setup()
  client.store.setState((s) => ({
    presence: { ...s.presence, features: [...(s.presence.features ?? []), ALWAYS_ALLOW_FEATURE] },
  }))
  renderWith(<SettingsScreen />, client, '/settings', '/settings/:section?')
}
/** Opens a heading of the Settings list by the words on it; its name is the first thing the link says. */
async function openPage(title: string) {
  const list = screen.getByRole('navigation', { name: 'Settings sections' })
  const links = within(list).getAllByRole('link')
  const link = links.find((l) => l.textContent?.startsWith(title))
  if (!link) throw new Error(`Settings has no page called ${title}`)
  await userEvent.click(link)
  expect(screen.getByRole('heading', { level: 2, name: title })).toBeTruthy()
}

describe('the Settings pages a notice names', () => {
  it('Always allowed is where "To stop" says it is', async () => {
    const [page, panel, title, ...rest] = SETTINGS_PLACES.alwaysAllowed
    expect(rest).toEqual([])
    open()
    await openPage(page)
    await userEvent.click(within(screen.getByRole('navigation', { name: page })).getByRole('link', { name: panel }))
    const list = await screen.findByTestId('always-allowed')
    expect(within(list).getByRole('heading', { name: title })).toBeTruthy()
  })

  it('the devices are on the page the "A device was added" notice names', async () => {
    const [page, ...rest] = SETTINGS_PLACES.devices
    expect(rest).toEqual([])
    open()
    await openPage(page)
    expect(document.getElementById('devices')).not.toBeNull()
  })
})
