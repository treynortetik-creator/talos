// #2072: with Claude's API blocked a sent message showed nothing for ~30 s. Between a delivered message and the first word of the
// agent (a `seen` receipt, a status row, a working thread) the thread now says "Waiting for <agent> to pick this up…", after a 15 s
// grace so the normal pickup (about 5 s) never flashes it. The relay's own "Can't reach Claude" row replaces it. Fake timers throughout.
import { API_UNREACHABLE_LABEL, type MessageT } from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { setup } from '../cards/helpers.tsx'

beforeEach(() => {
  vi.useFakeTimers()
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

let n = 0
const msg = (author: MessageT['author'], over: Partial<MessageT> = {}): MessageT =>
  ({
    id: `m_pick_${++n}`,
    thread_id: 'general',
    author,
    kind: 'text',
    text: 'hello',
    format: 'plain',
    attachments: [],
    via: 'app',
    seq: 100 + n,
    receipt: 'delivered',
    created_at: new Date().toISOString(),
    ...over,
  }) as MessageT
const put = (c: FakeClient, list: MessageT[]) =>
  c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: list } }))
const status = (c: FakeClient, state: 'working' | 'queued', label?: string) =>
  c.store.setState((s) => ({
    ...s,
    statuses: {
      general: { thread_id: 'general', state, ...(label ? { label } : {}), since: new Date().toISOString() },
    },
  }))
const idle = (c: FakeClient) => c.store.setState((s) => ({ ...s, statuses: {} }))
function open(c: FakeClient) {
  return render(
    <ClientProvider client={c}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="t/:thread" element={<ThreadView threadId="general" />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
}
const later = (ms: number) => act(() => void vi.advanceTimersByTime(ms))
const line = () => screen.queryByTestId('pickup-line')

describe('the pickup line', () => {
  it('shows 15 s after the send, not before, with the agent name and the queued line look', () => {
    const c = setup()
    put(c, [msg('owner')])
    open(c)
    later(14_999)
    expect(line()).toBeNull()
    later(2)
    const el = screen.getByTestId('pickup-line')
    expect(el.textContent).toBe('Waiting for Talos to pick this up…')
    expect(screen.getByRole('status').textContent).toBe('Waiting for Talos to pick this up…')
    expect(el.className).toContain('[overflow-anchor:none]')
    expect(el.className).not.toMatch(/\bhidden\b/)
  })

  it('counts the 15 s from the message send time, not from opening the thread', () => {
    const c = setup()
    put(c, [msg('owner', { created_at: new Date(Date.now() - 16_000).toISOString() })])
    open(c)
    later(0)
    expect(line()).not.toBeNull()
  })

  it('goes the moment the message is seen', () => {
    const c = setup()
    const m = msg('owner')
    put(c, [m])
    open(c)
    later(15_500)
    expect(line()).not.toBeNull()
    act(() => put(c, [{ ...m, receipt: 'seen' }]))
    expect(line()).toBeNull()
  })

  it('goes when the thread works, and when a status row arrives', () => {
    const c = setup()
    put(c, [msg('owner')])
    open(c)
    later(15_500)
    expect(line()).not.toBeNull()
    act(() => status(c, 'working'))
    expect(line()).toBeNull()
    expect(screen.getByTestId('stop-line')).toBeTruthy()
    act(() => idle(c))
    expect(line()).not.toBeNull()
    act(() => status(c, 'queued', 'Busy with another task'))
    expect(line()).toBeNull()
  })

  it('is replaced by the API label line', () => {
    const c = setup()
    put(c, [msg('owner')])
    open(c)
    later(15_500)
    expect(line()).not.toBeNull()
    act(() => status(c, 'queued', API_UNREACHABLE_LABEL))
    expect(line()).toBeNull()
    expect(screen.getByTestId('queued-line').textContent).toContain(API_UNREACHABLE_LABEL)
  })

  it('is not there for a message the agent already answered, or a newest row that is not the owner’s', () => {
    const c = setup()
    put(c, [msg('owner'), msg('agent', { text: 'done' })])
    open(c)
    later(20_000)
    expect(line()).toBeNull()
    act(() => put(c, [msg('agent', { text: 'one' }), msg('system', { text: 'note' })]))
    later(20_000)
    expect(line()).toBeNull()
  })

  it('is not there for a message still waiting to be sent, or one the Mac refused', () => {
    const c = setup()
    const { receipt: _r, ...unsent } = msg('owner')
    put(c, [unsent as MessageT])
    open(c)
    later(20_000)
    expect(line()).toBeNull()
    act(() => put(c, [msg('owner', { receipt: 'not_delivered' })]))
    later(20_000)
    expect(line()).toBeNull()
  })

  it('a new message starts its own 15 s', () => {
    const c = setup()
    const first = msg('owner')
    put(c, [first])
    open(c)
    later(15_500)
    expect(line()).not.toBeNull()
    act(() => put(c, [{ ...first, receipt: 'seen' }, msg('agent'), msg('owner')]))
    expect(line()).toBeNull()
    later(14_500)
    expect(line()).toBeNull()
    later(1000)
    expect(line()).not.toBeNull()
  })

  it('does not stay for a message that is minutes old and was never answered', () => {
    const c = setup()
    put(c, [msg('owner', { created_at: new Date(Date.now() - 20 * 60_000).toISOString() })])
    open(c)
    later(20_000)
    expect(line()).toBeNull()
  })

  // docs/OPTION-C.md "Why a message waits": a thread with its own session is not waiting on Main, so the hub shows no line for it.
  it('is not there on a thread with its own session, and is there on a shared one with the same message', () => {
    const c = setup()
    c.store.setState((s) => {
      const config = s.config as NonNullable<typeof s.config>
      const base = config.threads[0] as (typeof config.threads)[number]
      const threads = [...config.threads, { ...base, id: 'trip', name: 'Trip', kind: 'fixed', session: 'dedicated' }]
      return { ...s, threads: threads as never, config: { ...config, dedicated: { enabled: true }, threads } as never }
    })
    const own = msg('owner', { thread_id: 'trip' })
    c.store.setState((s) => ({ ...s, messages: { ...s.messages, trip: [own] } }))
    render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/trip']}>
          <Routes>
            <Route path="t/:thread" element={<ThreadView threadId="trip" />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    act(() => c.store.setState((s) => ({ ...s, messages: { ...s.messages, trip: [own] } })))
    later(20_000)
    expect(line()).toBeNull()
    cleanup()
    put(c, [msg('owner')])
    open(c)
    later(20_000)
    expect(line()).not.toBeNull()
  })
})
