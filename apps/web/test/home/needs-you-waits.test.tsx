// #1963: a thread that waits on the owner with no approval card is listed under Needs you, with its reason, and the one
// count behind Home's tab is the count the nav badge shows. The waits of a thread's own session (sign-in, usage limit, a
// start held at a prompt) travel in `workers.status`, not in the thread's status; the frames here are parsed by the protocol.
import { WorkersStatus, type WorkersStatusT } from '@talos-app/protocol'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { loadSnoozed, saveSnoozed } from '../../src/features/home/snooze.ts'
import { buildCompanionFrame } from '../../src/features/native/companion.ts'
import { BottomBar } from '../../src/features/threads/Nav.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

afterEach(cleanup)
beforeEach(() => localStorage.clear())

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const SINCE = '2026-10-28T15:30:00.000Z'

const workers = (item: Record<string, unknown>, supervisorOnline = true): WorkersStatusT =>
  WorkersStatus.parse({
    supported: true,
    supervisor_online: supervisorOnline,
    threads: [{ thread_id: 'general', ...item }],
    governor: { state: 'ok' },
    at: '2026-10-28T15:59:00.000Z',
  })

const home = (client: FakeClient, w?: WorkersStatusT, localSnoozed: ReadonlyMap<string, number> = new Map()) =>
  buildHome({ ...client.store.getState(), workers: w }, { nowMs: NOW, timeZone: 'UTC', localSnoozed })
const needsRows = (m: ReturnType<typeof buildHome>) => m.groups.find((g) => g.id === 'needs_you')?.rows ?? []

describe('waits that travel in workers.status', () => {
  it.each([
    ['sign-in needed', { state: 'live', needs_you: { kind: 'sign in', since: SINCE } }, /sign in/i],
    [
      'usage limit',
      { state: 'live', needs_you: { kind: 'usage limit', since: SINCE, resets_at: '2026-10-28T18:00:00.000Z' } },
      /usage limit/i,
    ],
    [
      'start held at a prompt',
      { state: 'starting', needs_you: { kind: 'trust this folder', since: SINCE } },
      /trust this folder/i,
    ],
  ])('%s: the thread is under Needs you, once, and counted', (_n, item, reason) => {
    const client = setup()
    const m = home(client, workers(item))
    const rows = needsRows(m)
    expect(rows.map((r) => r.id)).toEqual(['general'])
    expect(m.needsYouCount).toBe(1)
    const row = rows[0]
    expect(row?.kind === 'thread' ? row.reason : '').toMatch(reason)
  })

  it('a session that is not reporting (Mac offline) is not a live wait', () => {
    const client = setup()
    const m = home(client, workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } }, false))
    expect(needsRows(m)).toEqual([])
  })

  it('an idle thread with unread replies and a wait is under Needs you only, not Ready too', () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, unread: { general: 2 } }))
    const m = home(client, workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } }))
    const everywhere = m.groups.flatMap((g) => g.rows.map((r) => r.id)).filter((id) => id === 'general')
    expect(everywhere).toEqual(['general'])
  })

  it('a snoozed thread whose session waits stays on Home, in Up next with its reason (#1964)', () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, statuses: {}, unread: {} }))
    const wait = workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } })
    const m = home(client, wait, new Map([['general', NOW + 3_600_000]]))
    expect(needsRows(m)).toEqual([])
    const row = m.upNext.find((r) => r.id === 'general')
    expect(row?.kind === 'thread' ? row.reason : '').toMatch(/sign in/i)
  })

  it('archived and system threads stay out', () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      threads: s.threads.map((t) => (t.id === 'general' ? { ...t, archived: true } : t)),
    }))
    const w = workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } })
    expect(needsRows(home(client, w))).toEqual([])
  })
})

describe('a card already covers the thread', () => {
  it('snoozing the card does not put its needs_you thread back under Needs you', () => {
    const card = makeCard({ thread_id: 'general' })
    const client = setup({ cards: [card] })
    client.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: SINCE } },
    }))
    const m = home(client, undefined, new Map([[card.id, NOW + 60_000]]))
    expect(needsRows(m)).toEqual([])
    expect(m.needsYouCount).toBe(0)
  })
})

describe('the reason on the row', () => {
  const rowText = (client: FakeClient) => {
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <HomeScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    return screen.getByRole('region', { name: 'Needs you' }).querySelector('[data-row-id="general"]')?.textContent ?? ''
  }
  const flag = (client: FakeClient, label?: string) =>
    client.store.setState((s) => ({
      ...s,
      statuses: {
        general: {
          thread_id: 'general',
          state: 'needs_you' as const,
          since: new Date().toISOString(),
          ...(label ? { label } : {}),
        },
      },
    }))

  it('says "Waiting for you", never "Idle", when nothing else is known', () => {
    const client = setup()
    flag(client)
    const text = rowText(client)
    expect(text).toContain('Waiting for you')
    expect(text).not.toContain('Idle')
  })

  it("uses the agent's own label when it gave one", () => {
    const client = setup()
    flag(client, 'Pick a venue')
    expect(rowText(client)).toContain('Pick a venue')
  })

  it('names a sign-in as the cause', async () => {
    const client = setup()
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <HomeScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    await act(async () =>
      client.emit('workers.status', {
        status: workers({ state: 'live', needs_you: { kind: 'sign in', since: new Date().toISOString() } }),
      }),
    )
    const row = document.querySelector('[data-row-id="general"]')
    expect(row?.textContent).toMatch(/sign in/i)
    expect(row?.textContent).toContain('Needs you') // the pill, not "Ready"
    expect(row?.textContent).not.toContain('Ready')
    expect(row?.textContent).not.toContain('Idle')
  })
})

describe('one count for Home and the nav badge', () => {
  it('match with a card, a waiting thread and a snoozed card', async () => {
    const shown = makeCard({ thread_id: 'inbox' })
    const snoozedCard = makeCard({ thread_id: 'inbox' })
    const client = setup({ cards: [shown, snoozedCard] })
    localStorage.setItem('talos.home.snoozed', JSON.stringify({ [snoozedCard.id]: Date.now() + 3_600_000 }))
    client.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: new Date().toISOString() } },
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <BottomBar />
          <HomeScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    const badge = screen.getByLabelText(/\d+ need you/)
    const tab = screen.getByRole('tab', { name: /^Needs you \(\d+\)/ })
    expect(badge.textContent).toBe('2')
    expect(tab.textContent).toBe('Needs you (2)')
    // and a snooze made on Home reaches the badge at once
    await userEvent.click(screen.getByRole('button', { name: /More actions for Reply to the venue/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    expect(screen.getByRole('tab', { name: /^Needs you/ }).textContent).toBe('Needs you (1)')
    expect(within(screen.getByRole('navigation', { name: 'Main' })).getByLabelText(/\d+ need you/).textContent).toBe(
      '1',
    )
  })
})

describe('a wait that is also working or queued', () => {
  it.each([
    ['working', 'Building'],
    ['queued', undefined],
  ] as const)(
    'a thread with status %s and a sign-in wait is listed once, under Needs you, with the wait',
    (state, label) => {
      const client = setup()
      client.store.setState((s) => ({
        ...s,
        statuses: {
          general: { thread_id: 'general', state, since: '2026-10-28T15:59:30.000Z', ...(label ? { label } : {}) },
        },
      }))
      const m = home(client, workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } }))
      const all = [...m.groups.flatMap((g) => g.rows), ...m.upNext].filter((r) => r.id === 'general')
      expect(all).toHaveLength(1)
      const row = needsRows(m)[0]
      expect(row?.kind === 'thread' ? row.reason : '').toMatch(/sign in/i)
      expect(row?.at).toBe(SINCE) // the wait's time, not the working status's
    },
  )
})

describe('waits outlive the connection', () => {
  const wait = { state: 'live', needs_you: { kind: 'sign in', since: SINCE } }
  const set = (client: FakeClient, connection: 'online' | 'offline', bridge_online: boolean) =>
    client.store.setState((s) => ({ ...s, connection, presence: { ...s.presence, bridge_online } }))

  it.each([
    ['this app offline', 'offline', true],
    ['the Mac offline', 'online', false],
  ] as const)('%s: no row and no count, and the wait returns when both are online', (_n, connection, mac) => {
    const client = setup()
    set(client, connection, mac)
    const m = home(client, workers(wait))
    expect(needsRows(m)).toEqual([])
    expect(m.needsYouCount).toBe(0)
    const pet = (c: FakeClient) =>
      buildCompanionFrame({
        state: c.store.getState(),
        workers: workers(wait),
        signedIn: true,
        busy: false,
        failed: 0,
        lastReply: null,
        nowMs: NOW,
      })
    expect(pet(client).needs).toBe(0)
    expect(pet(client).rows.filter((r) => r.state === 'needs_you')).toEqual([])
    set(client, 'online', true)
    expect(home(client, workers(wait)).needsYouCount).toBe(1)
    expect(pet(client).needs).toBe(1)
    expect(pet(client).rows).toContainEqual({ thread_id: 'general', state: 'needs_you' })
  })
})

describe('snoozes when storage is full', () => {
  afterEach(() => saveSnoozed(new Map(), 0))
  it('a write that fails still shows in the next read, though the read succeeds with the old text', () => {
    saveSnoozed(new Map([['old', NOW + 1000]]), NOW)
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    saveSnoozed(
      new Map([
        ['old', NOW + 1000],
        ['new', NOW + 2000],
      ]),
      NOW,
    )
    spy.mockRestore()
    expect([...loadSnoozed(NOW).keys()].sort()).toEqual(['new', 'old'])
  })
})
