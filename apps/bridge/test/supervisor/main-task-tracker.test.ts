// MainTaskTracker: SDK Main's background tasks and subagents as the rows of the Your agent sheet (issue #1788). Every message is a
// fake of the SDK's own system message; no model and no claude run.
import { describe, expect, test } from 'bun:test'
import { AGENT_LIMITS } from '@talos-app/protocol'
import type { SdkMessage } from '../../src/sdk-thread/port.ts'
import { MainTaskTracker } from '../../src/supervisor/main-task-tracker.ts'

const T0 = Date.parse('2030-05-06T10:00:00.000Z')
const SESSION = 'sess_main_1'

function rig() {
  let now = T0
  const tracker = new MainTaskTracker(() => now)
  const say = (subtype: string, body: Record<string, unknown> = {}) =>
    tracker.onMessage({ type: 'system', subtype, session_id: SESSION, ...body } as SdkMessage)
  return {
    tracker,
    say,
    init: (session = SESSION) =>
      tracker.onMessage({ type: 'system', subtype: 'init', session_id: session } as SdkMessage),
    level: (tasks: Array<Record<string, unknown>>) => say('background_tasks_changed', { tasks }),
    advance: (ms: number) => {
      now += ms
    },
    rows: (canStop = true) => tracker.snapshot(canStop)?.rows ?? [],
  }
}
const shell = (id: string, extra: Record<string, unknown> = {}) => ({
  task_id: id,
  task_type: 'local_bash',
  description: `sleep for ${id}`,
  ...extra,
})

describe('MainTaskTracker', () => {
  test('marks live rows unknown and not stoppable when the child exits, and empties on the next init', () => {
    const r = rig()
    r.init()
    r.level([shell('b1')])
    r.say('task_started', { task_id: 'old', description: 'done', is_backgrounded: true })
    r.say('task_notification', { task_id: 'old', status: 'completed' })
    expect(r.tracker.exited()).toBe(true)
    const snap = r.tracker.snapshot(true)
    expect(snap?.can_stop).toBe(false)
    expect(Object.fromEntries((snap?.rows ?? []).map((x) => [x.id, [x.status, x.stoppable]]))).toEqual({
      b1: ['unknown', false],
      old: ['completed', false],
    })
    expect(r.tracker.isStoppable('b1')).toBe(false)
    r.advance(AGENT_LIMITS.keepEndedMs + 1)
    expect(r.rows()).toEqual([]) // the unknown row leaves like an ended one
    r.level([shell('b9')])
    expect(r.init()).toBe(true)
    expect(r.rows()).toEqual([]) // the new child starts empty
    expect(r.tracker.snapshot(true)?.can_stop).toBe(true)
  })

  test('turnEnded completes a foreground subagent that is still running, and leaves a background one', () => {
    const r = rig()
    r.init()
    r.say('task_started', { task_id: 'fg', description: 'review', task_type: 'local_agent', is_backgrounded: false })
    r.level([shell('b1')])
    r.advance(1000)
    expect(r.tracker.turnEnded()).toBe(true)
    expect(r.rows().find((x) => x.id === 'fg')).toMatchObject({
      status: 'completed',
      stoppable: false,
      ended_at: new Date(T0 + 1000).toISOString(),
    })
    expect(r.rows().find((x) => x.id === 'b1')).toMatchObject({ status: 'running', stoppable: true })
    expect(r.tracker.isStoppable('fg')).toBe(false)
    expect(r.tracker.turnEnded()).toBe(false)
  })

  test('strips control characters and long text, and drops a row whose id does not fit', () => {
    const r = rig()
    r.init()
    r.level([shell('b1', { description: `line\none‮${'x'.repeat(400)}` }), shell('x'.repeat(81)), shell('bad\nid')])
    expect(r.rows()).toHaveLength(1)
    const title = r.rows()[0]?.title ?? ''
    expect(title.length).toBeLessThanOrEqual(AGENT_LIMITS.text)
    expect(title).not.toMatch(/[\n‮]/)
  })
})
