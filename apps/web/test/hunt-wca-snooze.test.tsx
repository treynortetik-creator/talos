// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { buildHome } from '../src/features/home/groups.ts'
import { makeCard } from './cards/helpers.tsx'

const NOW = Date.parse('2026-10-28T16:00:00.000Z')

it('a snoozed card that has expired leaves Up next', () => {
  const card = makeCard({ title: 'Snoozed then expired', expires_at: new Date(NOW - 10 * 60_000).toISOString() })
  const model = buildHome(
    { cards: [card], threads: [], statuses: {}, unread: {}, inbox: [] },
    { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map([[card.id, NOW + 30 * 60_000]]) },
  )
  expect(model.needsYouCount).toBe(0)
  expect(model.upNext.map((r) => r.id)).toEqual([])
})
