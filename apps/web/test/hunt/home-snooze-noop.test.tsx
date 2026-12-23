// @vitest-environment jsdom
import type { ThreadStatusT } from '@talos-app/protocol'
import { act, screen } from '@testing-library/react'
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
    await userEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(document.querySelector('[data-group="working"]')).toBeNull()
    expect(before).toBe('working')
    expect(mascot()).toBe('working')
    act(() => put('idle', 1))
    await userEvent.click(screen.getByRole('tab', { name: 'Up next (1)' }))
    expect(screen.getByRole('button', { name: /More actions for General/ })).toBeTruthy()
    expect(screen.getByText('1 new')).toBeTruthy()
  })
})
