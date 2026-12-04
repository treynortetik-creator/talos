// The two screens that ask for a setup link (the paste step of /enroll and the Mac window's sign-in page) must never send a
// Mac owner to Terminal. In the Mac app they point at the menu item that connects the window; elsewhere they say where the
// link comes from. Linux has no app, so it is the one place a command is still named, and it says so plainly.
import { cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const shellState = vi.hoisted(() => ({ macApp: false, iphoneApp: false }))
vi.mock('../../src/lib/native/shell.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () => (shellState.macApp ? ({ kind: 'desktop' } as never) : null),
  inShell: () => shellState.macApp || shellState.iphoneApp,
}))

import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

/** The fake client's Mac announces itself as a Mac; a first pairing hears no features, so the host is only what this device remembers. */
function page(which: 'enroll' | 'login'): string {
  const client = createFakeClient()
  client.store.setState((s) => ({ presence: { ...s.presence, features: [] } }))
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client as never}>
        <MemoryRouter>{which === 'enroll' ? <EnrollPage /> : <LoginPage />}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return document.body.textContent ?? ''
}

beforeEach(() => {
  localStorage.clear()
  history.replaceState(null, '', '/enroll')
  shellState.macApp = false
  shellState.iphoneApp = false
})
afterEach(() => {
  cleanup()
  localStorage.clear()
})

for (const which of ['enroll', 'login'] as const) {
  describe(`${which} page`, () => {
    it('in the Mac app: names the menu item, no command, no Terminal', () => {
      shellState.macApp = true
      localStorage.setItem('talos.host', 'mac')
      const t = page(which)
      expect(t).toContain('Connect this Mac…')
      expect(t).not.toMatch(/Terminal|talos-app|terminal|command/)
    })
    it('a phone for a Mac: no Terminal, no command', () => {
      shellState.iphoneApp = true
      localStorage.setItem('talos.host', 'mac')
      const t = page(which)
      expect(t).not.toMatch(/Terminal|talos-app|command/i)
    })
    it('host not known: Mac is never sent to Terminal; Linux says it has no app', () => {
      shellState.iphoneApp = true
      const t = page(which)
      expect(t).not.toMatch(/Mac or Linux|on a Mac or/)
      expect(t).not.toMatch(/Terminal/)
      expect(t).toMatch(/Linux, which has no app yet/)
    })
    it('Linux says plainly that there is no app', () => {
      localStorage.setItem('talos.host', 'linux')
      if (which === 'enroll') expect(page(which)).toMatch(/no Talos app/)
    })
  })
}
