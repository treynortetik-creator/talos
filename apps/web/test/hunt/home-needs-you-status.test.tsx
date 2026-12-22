import { describe, expect, it } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { setup } from '../cards/helpers.tsx'

const NOW = Date.parse('2026-10-28T16:00:00.000Z')

function home(unread: Record<string, number>) {
  const client = setup()
  client.store.setState((s) => ({
    ...s,
    unread,
    statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: '2026-10-28T15:59:00.000Z' } },
  }))
  return buildHome(client.store.getState(), { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
}

describe('hunt: a thread whose status is needs_you (no card)', () => {
  it.each([
    ['with unread replies', { general: 2 }],
    ['with none', {}],
  ])('is under Needs you and counted, %s', (_n, unread) => {
    const m = home(unread)
    const needs = m.groups.find((g) => g.id === 'needs_you')?.rows.map((r) => r.id)
    expect(needs).toContain('general')
    expect(m.groups.find((g) => g.id === 'ready')?.rows.map((r) => r.id)).not.toContain('general')
    expect(m.needsYouCount).toBe(needs?.length)
    expect(m.needsYouCount).toBeGreaterThan(0)
  })

  it('stays hidden while snoozed locally', () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: '2026-10-28T15:59:00.000Z' } },
    }))
    const m = buildHome(client.store.getState(), {
      nowMs: NOW,
      timeZone: 'UTC',
      localSnoozed: new Map([['general', NOW + 60_000]]),
    })
    expect(m.groups.find((g) => g.id === 'needs_you')?.rows.map((r) => r.id)).not.toContain('general')
  })
})
