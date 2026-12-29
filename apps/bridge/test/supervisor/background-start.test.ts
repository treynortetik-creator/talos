import { expect, test } from 'bun:test'
import { backgroundStartedAt, noteBackgroundTasks, workChanged } from '../../src/sdk-thread/background-tasks.ts'
import type { Rec } from '../../src/sdk-thread/rec.ts'
import { MainTaskTracker } from '../../src/supervisor/main-task-tracker.ts'

test('each running task keeps its start across turns and overlapping tasks', () => {
  let now = 0
  const main = new MainTaskTracker(() => now)
  main.onMessage({ type: 'system', subtype: 'init', session_id: 's1' })
  const rec = { gen: 1, asks: { noting: (note: () => boolean) => note() } } as unknown as Rec
  const list = (at: number, latest: number | undefined, ...ids: string[]) => {
    now = at
    const tasks = ids.map((task_id) => ({ task_id, task_type: 'local_bash', description: 'run' }))
    const msg = { type: 'system', subtype: 'background_tasks_changed', tasks }
    main.onMessage(msg)
    main.turnEnded()
    noteBackgroundTasks(rec, msg, now)
    expect(main.liveTasks()).toEqual({ tasks: ids.length, taskStartedAt: latest ?? 0 })
    expect(backgroundStartedAt(rec)).toBe(latest)
    return workChanged(rec)
  }
  list(100, 100, 'a')
  expect(list(200, 100, 'a')).toBe(false)
  list(300, 300, 'a', 'b')
  list(400, 100, 'a')
  expect(list(500, 500, 'c')).toBe(true)
  list(600, undefined)
})
