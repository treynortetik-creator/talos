import { expect, test } from 'bun:test'
import { type ScheduleSnapshotT, WidgetRun } from '@talos-app/protocol'
import { HistoryStore } from '../../src/history-store.ts'
import { nextRuns } from '../../src/widgets/service.ts'
import { WidgetStore } from '../../src/widgets/store.ts'

test('a schedule with a long name still reaches Today, cut to what the server takes', () => {
  const job = { id: 'a', name: `${'a'.repeat(59)} b`, enabled: true, when: {}, next_run: '2030-01-01T09:00:00Z' }
  const runs = nextRuns({ health: {}, schedules: [job] } as unknown as ScheduleSnapshotT, 0)
  expect(runs.map((r) => WidgetRun.parse(r).name)).toEqual(['a'.repeat(59)])
})

test('two items with the same words: a tick on one stays on that one when the list is rewritten', () => {
  const store = new WidgetStore(new HistoryStore(':memory:'))
  const draft = { title: 'Shop', elements: [{ type: 'list' as const, items: [{ text: 'milk' }, { text: 'milk' }] }] }
  const made = store.save(1, 'main', draft)
  store.tick(2, made.id, [{ element: 0, item: 1, text: 'milk', done: true }])
  expect(store.save(3, 'main', draft, made.id).elements[0]).toMatchObject({ items: [{ done: false }, { done: true }] })
})
