// Jobs grouped by the thread they run in, and who runs each group (docs/OPTION-C.md "Thread schedules").
import { ThreadId } from '@talos-app/protocol'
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

describe('a thread whose id is "main" is not Main', () => {
  it("has its own group; Main's key is one no thread id can take", () => {
    const snap = VARIANTS.byThread()
    const g = groupByThread(
      { ...snap, schedules: snap.schedules.map((s) => (s.id === 'water-plants' ? { ...s, thread_id: 'main' } : s)) },
      NOW_MS,
      {
        threads: [...threads, { id: 'main', name: 'Mainland' }],
        agent: 'Nova',
        defaultThread: 'general',
        runner: () => 'main',
      },
    )
    const keys = g.map((x) => x.key)
    expect(keys).toContain('main')
    expect(keys.filter((k) => k === MAIN_GROUP)).toHaveLength(1)
    expect(g.find((x) => x.key === 'main')?.rows.map((r) => r.id)).toEqual(['water-plants'])
    expect(g.find((x) => x.key === MAIN_GROUP)?.rows.map((r) => r.id)).not.toContain('water-plants')
    expect(ThreadId.safeParse(MAIN_GROUP).success).toBe(false)
  })
})
