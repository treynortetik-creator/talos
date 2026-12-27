// S6 and S7 of the install review: the pairing page follows a new code that arrives while it is open (the Mac's "Make a new
// code" only changes the address fragment), gives up no later than the Mac does, and its dead-end screens (expired, said no, not
// confirmed in time) have a button that asks the Mac app for a fresh code. The real EnrollPage; only the passkey call, the
// network and the shell's door are stubbed.
// gate-reads: apps/desktop/Sources/TalosDesktopCore/EnrollOutput.swift
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newEnrollCode, SHELL_FEATURE_NEW_PAIR_CODE } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const shell = vi.hoisted(() => ({ mac: false, features: [] as string[], sent: [] as unknown[] }))
vi.mock('../../src/lib/native/shell.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () =>
    shell.mac
      ? ({
          kind: 'desktop',
          features: shell.features,
          bridge: {
            send: (m: unknown) => {
              shell.sent.push(m)
              return true
            },
          },
        } as never)
      : null,
  inShell: () => shell.mac,
}))

const enrollment = vi.hoisted(() => ({
  next: [] as Array<'ok' | 'expired'>,
  codes: [] as string[],
  release: [] as Array<() => void>,
  hold: false,
}))
vi.mock('../../src/features/auth/passkeys.ts', async (orig) => {
  const real = await orig<typeof import('../../src/features/auth/passkeys.ts')>()
  return {
    ...real,
    runEnrollment: vi.fn(async (code: string) => {
      enrollment.codes.push(code)
      if (enrollment.hold) await new Promise<void>((r) => enrollment.release.push(r))
      if (enrollment.next.shift() === 'expired') throw new real.EnrollError('expired', 'expired')
      return { words: ['amber', 'birch', 'cedar', 'dune'], deviceId: 'dev_1' }
    }),
  }
})

import { CONFIRM_WAIT_MS, EnrollPage } from '../../src/features/auth/EnrollPage.tsx'
import { useSession } from '../../src/features/auth/session.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { pairCodeArrived } from '../../src/lib/native/newPairCode.ts'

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
      return () => {}
    },
  }
  render(
    <ClientProvider client={client as never}>
      <MemoryRouter>
        <EnrollPage />
      </MemoryRouter>
    </ClientProvider>,
  )
  return { handlers }
}

/** What the Mac does for "Make a new code": the page does not reload, only the fragment changes. */
async function newCodeArrives(code = newEnrollCode()) {
  history.replaceState(null, '', `/enroll#${code}`)
  await act(async () => {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  })
  return code
}

const press = async (name: RegExp | string) =>
  act(async () => {
    screen.getByRole('button', { name }).click()
  })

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
  shell.mac = false
  shell.features = []
  shell.sent = []
  enrollment.next = []
  enrollment.codes = []
  enrollment.release = []
  enrollment.hold = false
  history.replaceState(null, '', `/enroll#${newEnrollCode()}`)
  vi.spyOn(useSession.getState(), 'refresh').mockResolvedValue(undefined as never)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('S6: the page follows a new code', () => {
  it('a new code in the address uses the new code, not the one it read first', async () => {
    renderPage()
    const fresh = await newCodeArrives()
    await press(/^Continue/)
    expect(enrollment.codes).toEqual([fresh])
  })

  it('a new code replaces an expired screen with the ready screen', async () => {
    enrollment.next = ['expired']
    renderPage()
    await press(/^Continue/)
    expect(screen.getByRole('heading', { name: 'This link expired' })).toBeTruthy()
    await newCodeArrives()
    expect(screen.queryByRole('heading', { name: 'This link expired' })).toBeNull()
    expect(screen.getByRole('button', { name: /^Continue/ })).toBeTruthy()
  })

  it('a new code replaces the four-words screen too, and the old run cannot bring its words back', async () => {
    enrollment.hold = true
    renderPage()
    await press(/^Continue/)
    const fresh = await newCodeArrives()
    await act(async () => {
      for (const r of enrollment.release) r() // the first run finishes late
    })
    expect(screen.queryByText('Check your computer')).toBeNull()
    expect(screen.getByRole('button', { name: /^Continue/ })).toBeTruthy()
    expect(enrollment.codes.length).toBe(1)
    enrollment.hold = false
    await press(/^Continue/)
    expect(enrollment.codes).toHaveLength(2)
    expect(enrollment.codes[1]).toBe(fresh)
  })

  it('an address that holds no code changes nothing', async () => {
    renderPage()
    history.replaceState(null, '', '/enroll#nonsense')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(screen.getByRole('button', { name: /^Continue/ })).toBeTruthy()
  })
})

describe('S6: one deadline, no longer than the Mac gives', () => {
  it('the page gives up before the Mac stops offering the words', () => {
    const swift = readFileSync(
      join(import.meta.dirname, '../../../desktop/Sources/TalosDesktopCore/EnrollOutput.swift'),
      'utf8',
    )
    const m = /defaultPinWait: TimeInterval = (\d+)/.exec(swift)
    expect(m, 'the Mac deadline is still named defaultPinWait').toBeTruthy()
    // a margin, not just "no longer": the page's clock starts before the Mac's, and the Mac's words must still be up when the page speaks
    expect(CONFIRM_WAIT_MS).toBeLessThanOrEqual(Number(m?.[1]) * 1000 - 3000)
  })

  it('in the Mac app the timeout card does not promise a Yes that the Mac no longer takes', async () => {
    shell.mac = true
    shell.features = [SHELL_FEATURE_NEW_PAIR_CODE]
    renderPage()
    await press(/^Continue/)
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_WAIT_MS + 100)
    })
    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/keeps listening|answer Yes|The words match/i)
    expect(text).toContain('nothing was connected')
    await press('Start again')
    expect(shell.sent).toEqual([{ type: 'new_pair_code' }])
  })

  it('on a phone the timeout card says nothing was connected and to start pairing again', async () => {
    renderPage()
    await press(/^Continue/)
    await act(async () => {
      vi.advanceTimersByTime(CONFIRM_WAIT_MS + 100)
    })
    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/keeps listening|finishes by itself/i)
    expect(text).toContain('nothing was connected')
  })
})

it('the window of a Mac that is not connected (its agent came back) has the button for it, no way through the menu bar', async () => {
  shell.mac = true
  shell.features = [SHELL_FEATURE_NEW_PAIR_CODE]
  sessionStorage.clear()
  history.replaceState(null, '', '/enroll')
  renderPage()
  await press('Connect this Mac')
  expect(shell.sent).toEqual([{ type: 'new_pair_code' }])
  const code = newEnrollCode()
  expect(pairCodeArrived(code)).toBe(true)
  await newCodeArrives(code)
  expect(enrollment.codes).toEqual([code]) // the answer to the press goes on to the words by itself
  expect(pairCodeArrived(newEnrollCode())).toBe(false) // a code nobody here asked for waits for Continue
})

describe('S7: the dead-end screens have a button', () => {
  for (const [name, heading] of [
    ['expired', 'This link expired'],
    ['denied', 'Your computer said no to this device'],
  ] as const) {
    const deadEnd = async () => {
      const { handlers } = renderPage()
      if (name === 'expired') enrollment.next = ['expired']
      await press(/^Continue/)
      if (name === 'expired') return
      await act(async () => {
        for (const h of handlers) h({ device_id: 'dev_1', ok: false })
      })
    }

    it(`${name} in the Mac app: Start again asks the Mac for a new code`, async () => {
      shell.mac = true
      shell.features = [SHELL_FEATURE_NEW_PAIR_CODE]
      await deadEnd()
      expect(screen.getByRole('heading', { name: heading })).toBeTruthy()
      await press('Start again')
      expect(shell.sent).toEqual([{ type: 'new_pair_code' }])
      expect(screen.getByRole('status').textContent).toMatch(/new code/i) // it says it is asking, never a silent click
    })

    it(`${name} in an older Mac app (no new-pair-code feature): no button that cannot work, the menu is named`, async () => {
      shell.mac = true
      await deadEnd()
      expect(screen.queryByRole('button', { name: 'Start again' })).toBeNull()
      expect(document.body.textContent).toContain('Connect this Mac…')
    })

    it(`${name} on a phone: a button to paste a new link`, async () => {
      await deadEnd()
      await press('Paste a new link')
      expect(screen.getByRole('button', { name: 'Paste setup link' })).toBeTruthy()
    })
  }
})
