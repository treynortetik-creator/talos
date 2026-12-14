// #1218 (review R1-1, R1-3): the page must not call another device's pin "done", and an already given approval skips the
// confirm step. The real EnrollPage; runEnrollment and the network are stubbed.
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const enroll = vi.hoisted(() => ({
  result: { words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' } as Record<string, unknown>,
}))
vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(async () => enroll.result),
}))

import { EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

let me: Record<string, unknown>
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
      <MemoryRouter initialEntries={['/enroll']}>
        <Routes>
          <Route path="/enroll" element={<EnrollPage />} />
          <Route path="/" element={<p>Home screen</p>} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}
const go = () =>
  act(async () => {
    screen.getByRole('button', { name: /^Continue/ }).click()
  })

beforeEach(() => {
  sessionStorage.clear()
  me = { device_id: 'dev_1', device_pinned: false }
  enroll.result = { words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' }
  vi.useFakeTimers({ shouldAdvanceTime: false })
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () => new Response(JSON.stringify(me), { status: 200, headers: { 'content-type': 'application/json' } }),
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

describe('EnrollPage pin checks', () => {
  it('the /api/me poll ignores a pin on a different device', async () => {
    me = { device_id: 'other', device_pinned: true }
    renderPage()
    await go()
    await act(async () => {
      vi.advanceTimersByTime(3500) // timing-ok: fake clock, one poll tick
    })
    expect(screen.queryByRole('heading', { name: 'This device is ready' })).toBeNull()
  })
  it('the /api/me poll finishes when the pinned device is this one', async () => {
    me = { device_id: 'dev_1', device_pinned: true }
    renderPage()
    await go()
    await act(async () => {
      vi.advanceTimersByTime(3500) // timing-ok: fake clock, one poll tick
    })
    expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
  })
  it('an already pinned result goes straight to done: no confirm words, no pending entry', async () => {
    enroll.result = { ...enroll.result, alreadyPinned: true }
    renderPage()
    await go()
    expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
    expect(screen.queryByText(/amber birch/)).toBeNull()
    expect(sessionStorage.getItem('talos.enroll.pending')).toBeNull()
  })
})
