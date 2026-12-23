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
  test('replaces its live set from background_tasks_changed', () => {
    const r = rig()
    r.init()
    r.level([shell('b1'), shell('b2', { task_type: 'monitor' })])
    expect(r.rows().map((x) => [x.id, x.kind, x.status, x.stoppable, x.background])).toEqual([
      ['b1', 'shell', 'running', true, true],
      ['b2', 'monitor', 'running', true, true],
    ])
    expect(r.rows()[0]?.title).toBe('sleep for b1')
    r.advance(1000)
    r.level([shell('b2', { task_type: 'monitor' })]) // b1 left the set: it ended, whatever edge was missed
    expect(r.rows().map((x) => [x.id, x.status, x.stoppable])).toEqual([
      ['b2', 'running', true],
      ['b1', 'completed', false],
    ])
    expect(r.rows()[1]?.ended_at).toBe(new Date(T0 + 1000).toISOString())
    r.level([])
    expect(r.rows().every((x) => x.status === 'completed')).toBe(true)
  })

  test('maps task_started task_progress task_notification to one row', () => {
    const r = rig()
    r.init()
    r.say('task_started', {
      task_id: 'a1',
      description: 'read the docs',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      is_backgrounded: true,
      parent_task_id: 'p0',
    })
    r.level([{ task_id: 'a1', task_type: 'local_agent', subagent_type: 'Explore', description: 'read the docs' }])
    r.advance(500)
    r.say('task_progress', {
      task_id: 'a1',
      description: 'read the docs',
      last_tool_name: 'Read',
      usage: { total_tokens: 1200 },
    })
    expect(r.rows()).toHaveLength(1)
    expect(r.rows()[0]).toMatchObject({
      id: 'a1',
      kind: 'subagent',
      type: 'Explore',
      title: 'read the docs',
      status: 'running',
      activity: 'Read',
      activity_source: 'tool',
      tokens: 1200,
      parent_id: 'p0',
      background: true,
      stoppable: true,
      started_at: new Date(T0).toISOString(),
    })
    r.say('task_progress', {
      task_id: 'a1',
      summary: 'Found three files',
      last_tool_name: 'Grep',
      usage: { total_tokens: 2000 },
    })
    expect(r.rows()[0]).toMatchObject({ activity: 'Found three files', activity_source: 'summary', tokens: 2000 })
    r.advance(500)
    r.say('task_notification', { task_id: 'a1', status: 'stopped', summary: 'x', output_file: '/x' })
    expect(r.rows()).toHaveLength(1)
    expect(r.rows()[0]).toMatchObject({
      status: 'killed',
      stoppable: false,
      ended_at: new Date(T0 + 1000).toISOString(),
    })
    r.say('task_progress', { task_id: 'a1', description: 'late', usage: { total_tokens: 9 } }) // a late word does not resurrect it
    expect(r.rows()[0]?.status).toBe('killed')
    r.say('task_updated', { task_id: 'a1', patch: { status: 'running' } })
    expect(r.rows()[0]?.status).toBe('killed')
  })

  test('shows a foreground subagent until its end edge', () => {
    const r = rig()
    r.init()
    r.say('task_started', {
      task_id: 'fg',
      description: 'review',
      task_type: 'local_agent',
      subagent_type: 'general-purpose',
      is_backgrounded: false,
    })
    r.level([]) // a level set never names a foreground subagent: it must stay
    expect(r.rows()[0]).toMatchObject({ id: 'fg', status: 'running', background: false, stoppable: true })
    r.say('task_progress', { task_id: 'fg', description: 'review', usage: { total_tokens: 1 } })
    expect(r.rows()[0]?.status).toBe('running')
    r.say('task_notification', { task_id: 'fg', status: 'completed' })
    expect(r.rows()[0]).toMatchObject({ status: 'completed', stoppable: false })
  })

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
