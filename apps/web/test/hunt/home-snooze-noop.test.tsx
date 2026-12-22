// @vitest-environment jsdom
import type { ThreadStatusT } from '@talos-app/protocol'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

// the mascot is drawn only in the Mac app
vi.mock('../../src/lib/native/detect.ts', async (original) => ({
  ...(await original<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const SNOOZED = new Map([['general', NOW + 3_600_000]])
type State = ThreadStatusT['state']

function home(state: State, o: { unread?: number; snoozed?: ReadonlyMap<string, number>; card?: boolean } = {}) {
  const client = setup({ cards: o.card ? [makeCard()] : [] })
  client.store.setState((s) => ({
    ...s,
    unread: { general: o.unread ?? 0 },
    statuses: { general: { thread_id: 'general', state, since: '2026-10-28T15:59:00.000Z' } },
  }))
  const m = buildHome(client.store.getState(), {
    nowMs: NOW,
    timeZone: 'UTC',
    localSnoozed: o.snoozed ?? SNOOZED,
  })
  const threads = (rows: typeof m.upNext) => rows.filter((r) => r.kind === 'thread').map((r) => r.id)
  return { groups: m.groups.filter((g) => threads(g.rows).length > 0).map((g) => g.id), upNext: threads(m.upNext) }
}

describe('hunt: a snoozed thread waits in Up next, whatever it does meanwhile', () => {
  it.each<[string, State, number]>([
    ['still working', 'working', 0],
    ['still working, with a reply', 'working', 1],
    ['gone idle with a reply', 'idle', 1],
    ['queued', 'queued', 1],
    ['waiting on the owner with a reply', 'needs_you', 1],
    ['waiting on the owner with no reply', 'needs_you', 0],
  ])('%s', (_name, state, unread) => {
    expect(home(state, { unread })).toEqual({ groups: [], upNext: ['general'] })
  })

  it('goes back to its own group when the snooze runs out', () => {
    const over = new Map([['general', NOW]])
    expect(home('working', { snoozed: over })).toEqual({ groups: ['working'], upNext: [] })
    expect(home('idle', { unread: 1, snoozed: over })).toEqual({ groups: ['ready'], upNext: [] })
  })

  it('has no row when it is idle with nothing new, or when its open card already stands for it', () => {
    expect(home('idle')).toEqual({ groups: [], upNext: [] })
    expect(home('idle', { unread: 1, card: true })).toEqual({ groups: [], upNext: [] })
  })

  it('never lists an archived thread', () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      unread: { general: 1 },
      threads: s.threads.map((t) => (t.id === 'general' ? { ...t, archived: true } : t)),
    }))
    const m = buildHome(client.store.getState(), { nowMs: NOW, timeZone: 'UTC', localSnoozed: SNOOZED })
    expect(m.upNext).toEqual([])
  })
})

describe('hunt: Home menu Snooze', () => {
  beforeEach(() => localStorage.clear())
  const at = () => new Date().toISOString()

  it('moves a Working row to Up next, keeps the mascot working, and keeps the next reply on Home', async () => {
    const client = setup()
    const put = (state: State, unread: number) =>
      client.store.setState((s) => ({
        ...s,
        unread: { general: unread },
        statuses: { general: { thread_id: 'general', state, since: at() } },
        // a second row keeps Home out of its empty state, where the mascot has its own rule
        cards: [makeCard({ title: 'Other card', thread_id: 'other' })],
        presence: { ...s.presence, bridge_online: true },
      }))
    put('working', 0)
    renderWith(<HomeScreen />, client)
    const mascot = () => document.querySelector('header [data-state]')?.getAttribute('data-state')
    const before = mascot()
    await userEvent.click(screen.getByRole('button', { name: /More actions for General/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    expect(document.querySelector('[data-group="working"]')).toBeNull()
    expect(before).toBe('working')
    expect(mascot()).toBe('working')
    act(() => put('idle', 1))
    await userEvent.click(screen.getByRole('tab', { name: 'Up next (1)' }))
    expect(screen.getByRole('button', { name: /More actions for General/ })).toBeTruthy()
    expect(screen.getByText('1 new')).toBeTruthy()
  })

  // the grey line and the status word on one row must not contradict each other
  it.each<[State, number, string | undefined, string, string]>([
    ['working', 0, undefined, 'Working…', 'Working'],
    ['queued', 0, undefined, 'Waiting its turn', 'Queued'],
    ['needs_you', 0, undefined, 'Waiting on you', 'Needs you'],
    ['needs_you', 2, undefined, '2 new', 'Needs you'],
    ['needs_you', 0, 'Pick a date', 'Pick a date', 'Needs you'],
    ['on_call', 1, undefined, '1 new', 'On a call'],
    ['idle', 1, undefined, '1 new', 'Ready'],
  ])('a snoozed %s row with %i unread and label %s reads "%s" / "%s"', async (state, unread, label, reason, word) => {
    localStorage.setItem('talos.home.snoozed', JSON.stringify({ general: Date.now() + 3_600_000 }))
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      unread: { general: unread },
      statuses: { general: { thread_id: 'general', state, since: at(), ...(label ? { label } : {}) } },
    }))
    renderWith(<HomeScreen />, client)
    await userEvent.click(screen.getByRole('tab', { name: 'Up next (1)' }))
    const row = document.querySelector<HTMLElement>('[data-row-id="general"]')
    if (!row) throw new Error('no row for the snoozed thread')
    expect(within(row).getByText(reason)).toBeTruthy()
    expect(within(row).getByText(word)).toBeTruthy()
    expect(within(row).queryByText('Idle')).toBeNull()
  })

  it.each(['done', 'failed', 'resolved', 'expired', 'superseded'])(
    'is not offered on a %s card in Done today',
    async (state) => {
      const card = makeCard({
        title: 'Sent invoice',
        state,
        created_at: at(),
        ...(state === 'expired' || state === 'superseded'
          ? {}
          : { resolution: { action: 'primary', at: at(), edited: false, payload_hash: 'sha256:x' } }),
      })
      renderWith(<HomeScreen />, setup({ cards: [card] }))
      await userEvent.click(screen.getByRole('button', { name: /More actions for Sent invoice/ }))
      const menu = screen.getByRole('dialog', { name: /Actions for Sent invoice/ })
      expect(within(menu).queryByRole('button', { name: 'Snooze' })).toBeNull()
      expect(within(menu).getByRole('button', { name: 'Close' })).toBeTruthy()
    },
  )

  it('goes away when the card is decided while its menu is open', async () => {
    const card = makeCard({ title: 'Reply to venue' })
    const client = setup({ cards: [card] })
    renderWith(<HomeScreen />, client)
    await userEvent.click(screen.getByRole('button', { name: /More actions for Reply to venue/ }))
    expect(screen.getByRole('button', { name: 'Snooze' })).toBeTruthy()
    act(() => client.store.setState((s) => ({ ...s, cards: [{ ...card, state: 'done' as const }] })))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull())
  })
})
