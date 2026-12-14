// #950: a sign-in tab left open while another tab finished pairing must notice the signed-in session and go into the app.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LoginPage } from '../../src/features/auth/LoginPage.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const me = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function renderLogin(deviceKey: () => Promise<unknown>) {
  const client = { ...createFakeClient(), deviceKey }
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client as never}>
        <MemoryRouter initialEntries={['/login']}>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/" element={<p>Home screen</p>} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('sign-in page when this browser is already paired', () => {
  it('goes into the app when /api/me says the device is pinned and its key reads', async () => {
    vi.stubGlobal('fetch', vi.fn(me(200, { device_pinned: true })))
    renderLogin(async () => ({ id: 'dev_1' }))
    expect(await screen.findByText('Home screen')).toBeTruthy()
  })

  // review R1-1: none of these may leave sign-in (the hook needs device_pinned === true AND a key that reads)
  it.each([
    ['pinned, but no key here', { device_pinned: true }, async () => null],
    ['pinned, but the key read throws', { device_pinned: true }, async () => Promise.reject(new Error('unreadable'))],
    ['not pinned, though a key reads', { device_pinned: false }, async () => ({ id: 'dev_1' })],
  ])('stays on sign-in when %s', async (_name, body, deviceKey) => {
    vi.stubGlobal('fetch', vi.fn(me(200, body)))
    const read = vi.fn(deviceKey)
    renderLogin(read)
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText('Sign in with passkey')).toBeTruthy()
    expect(screen.queryByText('Home screen')).toBeNull()
  })

  it('stays on sign-in when signed out', async () => {
    vi.stubGlobal('fetch', vi.fn(me(401, { error: 'unauthorized' })))
    renderLogin(async () => ({ id: 'dev_1' }))
    await waitFor(() => expect(fetch).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByText('Sign in with passkey')).toBeTruthy()
    expect(screen.queryByText('Home screen')).toBeNull()
  })
})
