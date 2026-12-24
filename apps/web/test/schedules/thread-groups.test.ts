import { describe, expect, it } from 'vitest'
import { groupByThread, MAIN_GROUP, type Runner } from '../../src/features/schedules/logic.ts'
import { NOW_MS, VARIANTS } from './variants.ts'

const threads = [
  { id: 'general', name: 'General' },
  { id: 'trip', name: 'Trip' },
  { id: 'garden', name: 'Garden' },
  { id: 'shared_one', name: 'Rota' },
  { id: 'archived_one', name: 'Old plans', archived: true },
]
const group = (runner: (id: string | null) => Runner = () => 'main') =>
  groupByThread(VARIANTS.byThread(), NOW_MS, { threads, agent: 'Nova', defaultThread: 'general', runner })

describe('groupByThread', () => {
  it("Main first, then each thread in the list's order; a thread that is archived or gone folds into Main", () => {
    const g = group()
    expect(g.map((x) => x.key)).toEqual([MAIN_GROUP, 'trip', 'garden', 'shared_one'])
    expect(g[0]?.name).toBe('Nova')
    expect(g[0]?.rows.map((r) => r.id).sort()).toEqual(['daily-summary', 'gone-thread-job'])
    expect(g[1]?.rows.map((r) => r.id)).toEqual(['packing-check', 'trip-backup', 'trip-both', 'hotel-watch']) // on jobs before the off one
    expect(g[1]?.name).toBe('Trip')
    expect(g[3]?.name).toBe('Rota')
  })
})
