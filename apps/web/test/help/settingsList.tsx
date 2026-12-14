import { dedicatedSettings } from '@talos-app/protocol'
// Renders the real Settings screen and returns the rows of its section list, in order.
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

export async function renderSettingsLinks(title: string): Promise<string[]> {
  const client = createFakeClient({})
  client.store.setState((s) => ({
    config: s.config && { ...s.config, dedicated: { ...dedicatedSettings(s.config), enabled: true } },
  }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/settings/:section?" element={<SettingsScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  const nav = await screen.findByRole('navigation', { name: 'Settings sections' })
  const row = [...nav.querySelectorAll('a')].find((a) => a.textContent?.startsWith(title))
  if (!row) throw new Error(`Missing Settings group ${title}`)
  await userEvent.click(row)
  const group = await screen.findByRole('navigation', { name: title })
  const links = [...group.querySelectorAll('a')].map((a) => a.textContent ?? '')
  cleanup()
  return links
}
