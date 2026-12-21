// gate-reads: apps/desktop/Sources/TalosDesktopCore/EnrollOutput.swift
// #850: a reload while the computer still asks to confirm must come back to the pending confirmation (same four words), and
// the approval then opens Talos. The real EnrollPage; only the passkey call and the network are stubbed.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newEnrollCode } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/features/auth/passkeys.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/features/auth/passkeys.ts')>()),
  runEnrollment: vi.fn(async () => ({ words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' })),
}))

import { CONFIRM_WAIT_MS, EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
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
  return { handlers, client }
}

beforeEach(() => {
  sessionStorage.clear()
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

describe('reload while waiting for the computer', () => {
  it('shows the pending confirmation again and finishes after approval', async () => {
    const first = renderPage()
    await act(async () => {
      screen.getByRole('button', { name: /^Continue/ }).click()
    })
    expect(screen.getByTestId('fingerprint').textContent).toBe('amber birch cedar dune')
    cleanup() // the reload: same address, same tab storage, a fresh page
    expect(first.handlers.length).toBe(0)
    const second = renderPage()
    expect(screen.getByTestId('fingerprint').textContent).toBe('amber birch cedar dune')
    await act(async () => {
      for (const h of second.handlers) h({ device_id: 'dev_1', ok: true })
    })
    expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
  })

  async function toConfirm() {
    const view = renderPage()
    await act(async () => {
      screen.getByRole('button', { name: /^Continue/ }).click()
    })
    expect(screen.getByTestId('fingerprint')).toBeTruthy()
    return view
  }
  const pinned = async (v: { handlers: PinnedHandler[] }, ok: boolean) =>
    act(async () => {
      for (const h of v.handlers) h({ device_id: 'dev_1', ok })
    })

  it('after the timeout card, a reload shows the timeout card, not a new wait', async () => {
    await toConfirm()
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_WAIT_MS + 100)
    })
    expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    cleanup()
    renderPage()
    expect(screen.queryByText('Check your computer')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
  })

  it('a reload after the deadline (hours later) shows the timeout card', async () => {
    await toConfirm()
    cleanup() // closed before the page itself gave up
    vi.setSystemTime(Date.now() + 3 * 3600_000)
    renderPage()
    expect(screen.queryByText('Check your computer')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
  })

  it('#1538: a saved deadline far in the future is capped at one wait from now', async () => {
    await toConfirm()
    cleanup()
    const key = 'talos.enroll.pending'
    const saved = JSON.parse(sessionStorage.getItem(key) as string)
    sessionStorage.setItem(key, JSON.stringify({ ...saved, deadline: Date.now() + 3 * 3600_000 }))
    renderPage()
    expect(screen.getByTestId('fingerprint')).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_WAIT_MS + 1000)
    })
    expect(screen.queryByText('Check your computer')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
  })

  it('#1538: the page waits less than the Mac app offers the four words for (web CONFIRM_WAIT_MS vs Swift defaultPinWait)', () => {
    const swift = readFileSync(join(__dirname, '../../../desktop/Sources/TalosDesktopCore/EnrollOutput.swift'), 'utf8')
    const macSeconds = Number(/static let defaultPinWait: TimeInterval = (\d+)/.exec(swift)?.[1])
    expect(macSeconds).toBeGreaterThan(0)
    expect(CONFIRM_WAIT_MS).toBeLessThan(macSeconds * 1000)
  })

  it('a reload mid-wait gives up at the original deadline, not a fresh one', async () => {
    await toConfirm()
    await act(async () => {
      vi.advanceTimersByTime(45_000)
    })
    cleanup()
    renderPage()
    expect(screen.getByTestId('fingerprint')).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_WAIT_MS - 45_000 - 500)
    })
    expect(screen.getByTestId('fingerprint')).toBeTruthy()
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    expect(screen.queryByText('Check your computer')).toBeNull()
    expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
  })

  it('a different code in the address ignores the saved entry', async () => {
    await toConfirm()
    cleanup()
    history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
    renderPage()
    expect(screen.queryByTestId('fingerprint')).toBeNull()
    expect(screen.getByRole('button', { name: /^Continue/ })).toBeTruthy()
  })

  it('does not write the setup code into storage', async () => {
    await toConfirm()
    const code = location.hash.slice(1)
    expect(code.length).toBeGreaterThan(8)
    expect(sessionStorage.getItem('talos.enroll.pending')).not.toContain(code)
  })

  it('removes the entry after done and after denied', async () => {
    const a = await toConfirm()
    expect(sessionStorage.getItem('talos.enroll.pending')).not.toBeNull()
    await pinned(a, true)
    expect(screen.getByRole('heading', { name: 'This device is ready' })).toBeTruthy()
    expect(sessionStorage.getItem('talos.enroll.pending')).toBeNull()
    cleanup()
    sessionStorage.clear()
    const b = await toConfirm()
    await pinned(b, false)
    expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
    expect(sessionStorage.getItem('talos.enroll.pending')).toBeNull()
  })

  it('reopens the socket unpinned on restore, and only then', async () => {
    const first = await toConfirm()
    expect(first.client.start).toHaveBeenCalledTimes(1) // the fresh enrollment's own start
    cleanup()
    const second = renderPage()
    expect(second.client.start).toHaveBeenCalledTimes(1)
    expect(second.client.start).toHaveBeenCalledWith({ pinned: false })
  })

  it('a denial that arrives after a reload shows denied, mid-wait or on the timeout card', async () => {
    await toConfirm()
    cleanup()
    const mid = renderPage()
    await pinned(mid, false)
    expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Your computer has not answered' })).toBeNull()
    cleanup()
    sessionStorage.clear()
    await toConfirm()
    cleanup()
    vi.setSystemTime(Date.now() + 3600_000)
    const late = renderPage()
    expect(screen.getByRole('heading', { name: 'Your computer has not answered' })).toBeTruthy()
    await pinned(late, false)
    expect(screen.getByRole('heading', { name: 'Your computer said no to this device' })).toBeTruthy()
  })
})
