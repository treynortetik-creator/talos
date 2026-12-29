import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type BellOptions, buildBell } from '../../src/features/bell/lines.ts'
import { threadOpened } from '../../src/features/bell/opened.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { approved, at, card, NOW, world } from './world.tsx'

beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const build = (client: FakeClient, o: Partial<BellOptions> = {}) =>
  buildBell(client.store.getState(), {
    nowMs: NOW,
    localSnoozed: new Map(),
    opened: useBellStore.getState().opened,
    ...o,
  })
const failedLines = (client: FakeClient) => build(client).notices

const fail = (client: FakeClient, id: string) =>
  act(() => {
    client.store.setState((s) => ({
      ...s,
      cards: s.cards.map((c) =>
        c.id === id
          ? { ...c, state: 'failed' as const, resolution: approved(2), result: { ok: false, text: 'No.', at: at(1) } }
          : c,
      ),
    }))
  })

const onCard = (client: FakeClient, id: string) =>
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[`/card/${id}`]}>
        <Sidebar />
      </MemoryRouter>
    </ClientProvider>,
  )

describe('seen', () => {
  it('a card opened while pending is still listed when it fails later', () => {
    const c = card()
    const client = world([c])
    onCard(client, c.id)
    cleanup()
    fail(client, c.id)
    expect(failedLines(client)).toHaveLength(1)
  })
})

describe('a notice leaves once its thread has been opened', () => {
  const at0 = { state: 'failed' as const, resolution: approved(2), result: { ok: false, text: 'No.', at: at(1) } }
  const listed = (client: FakeClient, seen: Record<string, number> = {}) =>
    build(client, { threadOpened: threadOpened(client.store.getState(), seen) })
  it('here, or on another device by the read mark; one opened before it failed is still listed', () => {
    const c = card(at0)
    const client = world([c])
    expect(listed(client, { [c.thread_id]: NOW - 120_000 }).notices).toHaveLength(1)
    expect(listed(client, { [c.thread_id]: NOW }).notices).toHaveLength(0)
    const later = { id: 'm1', thread_id: c.thread_id, author: 'agent', created_at: at(0), seq: 9 }
    client.store.setState((s) => ({ ...s, messages: { [c.thread_id]: [later as never] }, readUpto: {} }))
    expect(listed(client).notices).toHaveLength(1)
    client.store.setState({ readUpto: { [c.thread_id]: 9 } })
    expect(listed(client).notices).toHaveLength(0)
  })
})
