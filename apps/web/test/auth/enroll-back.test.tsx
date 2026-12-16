// #866: Back from /enroll#<link> to a bare /enroll puts the manual entry form back (only the fragment changes, so the page
// is not reloaded); a link that arrives afterwards still reaches the Continue screen.
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(),
}))

import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { runEnrollment } from '../../src/features/auth/passkeys.ts'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

function renderPage() {
  const client = {
    ...createFakeClient(),
    ensureDevice: vi.fn(),
    start: vi.fn(async () => {}),
    setPinned: vi.fn(),
    onFrame: () => () => {},
  }
  render(
    <ClientProvider client={client as never}>
      <MemoryRouter>
        <EnrollPage />
      </MemoryRouter>
    </ClientProvider>,
  )
}

/** The address fragment changes without a reload, as when the browser steps through history. */
async function goTo(fragment: string) {
  history.replaceState(null, '', `/enroll${fragment}`)
  await act(async () => {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  })
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify({ device_pinned: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  )
  history.replaceState(null, '', '/enroll')
  vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue(undefined as never)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Back from a setup link', () => {
  it('restores the manual entry form when the fragment goes away', async () => {
    renderPage()
    expect(screen.getByLabelText('Or type the link or code')).toBeTruthy()
    await goTo(`#${newEnrollCode()}`)
    expect(screen.queryByLabelText('Or type the link or code')).toBeNull()
    expect(screen.getByRole('button', { name: /^Continue with passkey/ })).toBeTruthy()
    await goTo('')
    expect(screen.getByLabelText('Or type the link or code')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Continue with passkey/ })).toBeNull()
  })

  it('still takes a new link after going back', async () => {
    renderPage()
    await goTo(`#${newEnrollCode()}`)
    await goTo('')
    await goTo(`#${newEnrollCode()}`)
    expect(screen.getByRole('button', { name: /^Continue with passkey/ })).toBeTruthy()
  })

  // A pairing already under way is not interrupted by Back: only the "ready" step gives way to the entry form.
  it('leaves a running pairing alone', async () => {
    vi.mocked(runEnrollment).mockReturnValue(new Promise(() => {}))
    renderPage()
    await goTo(`#${newEnrollCode()}`)
    await act(async () => {
      screen.getByRole('button', { name: /^Continue with passkey/ }).click()
    })
    expect(screen.getByText('Setting up…')).toBeTruthy()
    await goTo('')
    expect(screen.getByText('Setting up…')).toBeTruthy()
    expect(screen.queryByLabelText('Or type the link or code')).toBeNull()
  })

  it('leaves a pairing that waits for the Mac alone', async () => {
    vi.mocked(runEnrollment).mockResolvedValue({
      words: ['amber', 'birch', 'cedar', 'dune'],
      deviceId: 'dev_1',
    } as never)
    renderPage()
    await goTo(`#${newEnrollCode()}`)
    await act(async () => {
      screen.getByRole('button', { name: /^Continue with passkey/ }).click()
    })
    expect(screen.getByText('Check your computer')).toBeTruthy()
    await goTo('')
    expect(screen.getByText('Check your computer')).toBeTruthy()
    expect(screen.queryByLabelText('Or type the link or code')).toBeNull()
  })
})
