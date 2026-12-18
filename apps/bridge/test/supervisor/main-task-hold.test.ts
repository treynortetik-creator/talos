// Does something still run that a turn's end waits for (#2058)? A sub-agent does; a plain shell command or a monitor does not.
import { describe, expect, test } from 'bun:test'
import type { SdkMessage } from '../../src/sdk-thread/port.ts'
import { MainTaskTracker } from '../../src/supervisor/main-task-tracker.ts'

const say = (t: MainTaskTracker, m: Record<string, unknown>) =>
  t.onMessage({ type: 'system', ...m } as unknown as SdkMessage)
const ready = () => {
  const t = new MainTaskTracker(() => 1000)
  say(t, { subtype: 'init', session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41' })
  return t
}
const start = (t: MainTaskTracker, id: string, task_type: string) =>
  say(t, { subtype: 'task_started', task_id: id, task_type, description: 'a made-up job', tool_use_id: `tool-${id}` })

describe('holdsCompletion', () => {
  test('nothing running: no', () => {
    expect(ready().holdsCompletion()).toBe(false)
  })
  test('a background sub-agent holds the end', () => {
    const t = ready()
    start(t, 'a1', 'local_agent')
    expect(t.holdsCompletion()).toBe(true)
  })
  test('a plain shell command does not, and neither does a monitor', () => {
    const t = ready()
    start(t, 's1', 'local_bash')
    start(t, 'm1', 'monitor')
    expect(t.stoppableIds().length).toBe(2)
    expect(t.holdsCompletion()).toBe(false)
  })
  test('it lets go when the sub-agent ends', () => {
    const t = ready()
    start(t, 'a1', 'local_agent')
    say(t, { subtype: 'task_notification', task_id: 'a1', status: 'completed' })
    expect(t.holdsCompletion()).toBe(false)
  })
  test('a child that is gone holds nothing', () => {
    const t = ready()
    start(t, 'a1', 'local_agent')
    t.exited()
    expect(t.holdsCompletion()).toBe(false)
  })
})
