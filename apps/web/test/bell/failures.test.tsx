// Which failed approvals the bell lists, and when one counts as seen.
import { CardUpdateFrame } from '@talos-app/protocol'
import { act, cleanup, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type BellOptions, buildBell } from '../../src/features/bell/lines.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { onCardUpdate } from '../../src/lib/socket-frames-cards.ts'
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
const failedLines = (client: FakeClient) => build(client).lines.filter((l) => l.kind === 'failed')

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

describe('listed', () => {
  const late = (over: Record<string, unknown> = {}) =>
    card({ state: 'expired', reason: 'mac_offline_too_long', created_at: at(20), ...over })

  it('an approval that arrived too late, in words true for a Kill too', () => {
    const client = world([late()])
    expect(failedLines(client)[0]?.fact).toEqual(
      expect.stringMatching(/^Your tap took too long to arrive, so nothing ran and this card was closed\./),
    )
  })

  // the relay's update for a late tap carries no time of its own
  const tooLate = (client: FakeClient, id: string) => {
    const frame = CardUpdateFrame.parse({
      v: 1,
      id: '01JAAAAAAAAAAAAAAAAAAAAAAA',
      ts: at(0),
      type: 'card.update',
      card_id: id,
      state: 'expired',
      reason: 'mac_offline_too_long',
    })
    onCardUpdate({ set: client.store.setState, bumpSeq: () => {} } as never, frame)
  }

  it('it leaves 48 hours after its expiry', () => {
    const c = card({ created_at: at(5 * 24 * 60), expires_at: at(49 * 60) })
    const client = world([c])
    tooLate(client, c.id)
    expect(failedLines(client)).toHaveLength(0)
  })
})

describe('what stays listed', () => {
  it('an approved card that failed, until it is opened once', () => {
    const c = card({ state: 'failed', resolution: approved(2), result: { ok: false, text: 'No.', at: at(1) } })
    const client = world([c])
    expect(failedLines(client).map((l) => l.to)).toEqual([`/card/${c.id}`])
    onCard(client, c.id)
    expect(failedLines(client)).toHaveLength(0)
  })

  it('an altered card, under its own title', () => {
    const c = card({ title: 'Altered', payload_hash: `sha256:${'1'.repeat(64)}` })
    const client = world([c])
    expect(build(client).lines.find((l) => l.to === `/card/${c.id}`)).toMatchObject({
      kind: 'unverified',
      title: 'Altered',
    })
  })
})
