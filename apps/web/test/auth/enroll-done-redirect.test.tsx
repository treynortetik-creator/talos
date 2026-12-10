// #1220: the "This device is ready" screen schedules a redirect Home. A second setup link opened in the same tab before it
// fires must stay on its own setup screen; the old redirect belongs to the pairing that scheduled it. The real EnrollPage and
// parser; only the passkey call and the network are stubbed.
import { newEnrollCode } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(async () => ({ words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' })),
}))

import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

type PinnedHandler = (f: { device_id: string; ok: boolean }) => void

function renderPage() {
  const handlers: PinnedHandler[] = []
  const client = {
    ...createFakeClient(),
    ensureDevice: vi.fn(),
    start: vi.fn(async () => {}),
    setPinned: vi.fn(),
    onFrame: (type: string, h: PinnedHandler) => {
      if (type === 'device.pinned') handlers.push(h)
      return () => {
        const i = handlers.indexOf(h)
        if (i >= 0) handlers.splice(i, 1)
      }
    },
  }
  render(
    <ClientProvider client={client as never}>
      <MemoryRouter initialEntries={['/enroll']}>
        <Routes>
          <Route path="/enroll" element={<EnrollPage />} />
          <Route path="/" element={<p>Home screen</p>} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  return { handlers }
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: false })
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
  history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
  vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue(undefined as never)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function toDone() {
  const { handlers } = renderPage()
  await act(async () => {
    screen.getByRole('button', { name: /^Continue/ }).click()
  })
  await act(async () => {
    for (const h of handlers) h({ device_id: 'dev_1', ok: true })
  })
  expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
}

describe('the success screen redirect belongs to its own pairing', () => {
  it('a replacement setup link opened before the redirect stays on its setup screen', async () => {
    await toDone()
    await act(async () => {
      vi.advanceTimersByTime(500) // timing-ok: a fake clock, not a wait; scaled it passed the 1.5 s redirect it must stay under
    })
    await act(async () => {
      history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
      dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(screen.getByRole('button', { name: 'Continue with passkey' })).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(t(5000))
    })
    expect(screen.queryByText('Home screen')).toBeNull()
    expect(screen.getByRole('button', { name: 'Continue with passkey' })).toBeTruthy()
  })

  it('with no replacement link the success screen still goes Home after its delay', async () => {
    await toDone()
    expect(screen.queryByText('Home screen')).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(t(5000))
    })
    expect(screen.getByText('Home screen')).toBeTruthy()
  })
})
