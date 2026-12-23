// #2072: with Claude's API blocked a sent message showed nothing for ~30 s. Between a delivered message and the first word of the
// agent (a `seen` receipt, a status row, a working thread) the thread now says "Waiting for <agent> to pick this up…", after a 15 s
// grace so the normal pickup (about 5 s) never flashes it. The relay's own "Can't reach Claude" row replaces it. Fake timers throughout.
import type { MessageT } from '@talos-app/protocol'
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
})
