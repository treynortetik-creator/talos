// MainTaskTracker: SDK Main's background tasks and subagents as the rows of the Your agent sheet (issue #1788). Every message is a
// fake of the SDK's own system message; no model and no claude run.
import { describe, expect, test } from 'bun:test'
import { AGENT_LIMITS } from '@talos-app/protocol'
import type { SdkMessage } from '../../src/sdk-thread/port.ts'
import { EDGE_ONLY_QUIET_MS, MainTaskTracker } from '../../src/supervisor/main-task-tracker.ts'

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
  test('says nothing until the child has said init, then an empty snapshot that can stop', () => {
    const r = rig()
    expect(r.tracker.snapshot(true)).toBeUndefined()
    r.init()
    expect(r.tracker.snapshot(true)).toMatchObject({ session_id: SESSION, source: 'mod', can_stop: true, rows: [] })
    expect(r.tracker.snapshot(false)).toMatchObject({ can_stop: false })
  })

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

  test('hides ambient tasks', () => {
    const r = rig()
    r.init()
    r.level([shell('quiet', { ambient: true }), shell('shown')])
    r.say('task_started', { task_id: 'edge-quiet', description: 'watcher', ambient: true })
    r.say('task_started', { task_id: 'edge-skip', description: 'no transcript', skip_transcript: true })
    expect(r.rows().map((x) => x.id)).toEqual(['shown'])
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

  test('maps completed, failed and updated end statuses', () => {
    const r = rig()
    r.init()
    for (const id of ['c', 'f', 'k']) r.say('task_started', { task_id: id, description: id, is_backgrounded: true })
    r.say('task_notification', { task_id: 'c', status: 'completed' })
    r.say('task_notification', { task_id: 'f', status: 'failed' })
    r.say('task_updated', { task_id: 'k', patch: { status: 'killed', end_time: T0 - 5 } })
    expect(Object.fromEntries(r.rows().map((x) => [x.id, x.status]))).toEqual({
      c: 'completed',
      f: 'failed',
      k: 'killed',
    })
    r.say('task_started', { task_id: 'p', description: 'p' })
    r.say('task_updated', { task_id: 'p', patch: { status: 'paused', description: 'p2' } })
    expect(r.rows().find((x) => x.id === 'p')).toMatchObject({ status: 'waiting', title: 'p2', stoppable: true })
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

  test('a child that exits before it said init, or never started, publishes nothing', () => {
    const r = rig()
    expect(r.tracker.exited()).toBe(false)
    expect(r.tracker.snapshot(true)).toBeUndefined()
  })

  test('marks worker_restart notifications killed', () => {
    const r = rig()
    r.init()
    r.level([shell('b1')])
    r.say('task_notification', { task_id: 'b1', status: 'stopped', reason: 'worker_restart' })
    expect(r.rows()[0]).toMatchObject({ status: 'killed', stoppable: false })
    r.say('task_started', { task_id: 'b2', description: 'x', is_backgrounded: true })
    r.say('task_notification', { task_id: 'b2', status: 'completed', reason: 'worker_restart' })
    expect(r.rows().find((x) => x.id === 'b2')?.status).toBe('killed')
  })

  test('keeps at most 50 rows and drops ended ones first', () => {
    const r = rig()
    r.init()
    const ids = Array.from({ length: 60 }, (_, i) => `t${String(i).padStart(2, '0')}`)
    for (const id of ids.slice(0, 20)) r.say('task_started', { task_id: id, description: id, is_backgrounded: true })
    for (const id of ids.slice(0, 20)) {
      r.advance(10)
      r.say('task_notification', { task_id: id, status: 'completed' })
    }
    r.level(ids.slice(20, 60).map((id) => shell(id))) // 40 live
    const rows = r.rows()
    expect(rows).toHaveLength(AGENT_LIMITS.rows)
    expect(rows.filter((x) => x.status === 'running')).toHaveLength(40)
    const endedKept = rows.filter((x) => x.status === 'completed').map((x) => x.id)
    expect(endedKept).toEqual(ids.slice(10, 20).reverse()) // the newest ended ones
    r.level(
      ids
        .slice(0, 55)
        .filter((_, i) => i >= 20)
        .map((id) => shell(id)),
    ) // 35 live: still under the cap
    expect(r.rows().filter((x) => x.status === 'running')).toHaveLength(35)
    // more than 50 live: only live rows, 50 of them
    r.level(ids.map((id) => shell(id)))
    expect(r.rows()).toHaveLength(AGENT_LIMITS.rows)
    expect(r.rows().every((x) => x.status === 'running')).toBe(true)
  })

  test('drops an ended row 10 minutes after it ended', () => {
    const r = rig()
    r.init()
    r.say('task_started', { task_id: 'a', description: 'a', is_backgrounded: true })
    r.say('task_notification', { task_id: 'a', status: 'completed' })
    r.advance(AGENT_LIMITS.keepEndedMs - 1)
    expect(r.rows()).toHaveLength(1)
    r.advance(2)
    expect(r.rows()).toHaveLength(0)
  })

  test('clears on a new session id from a new child, but a new session id in the same child keeps its live rows', () => {
    const r = rig()
    r.init()
    r.level([shell('b1')])
    r.say('task_started', { task_id: 'old', description: 'old', is_backgrounded: true })
    r.say('task_notification', { task_id: 'old', status: 'completed' })
    expect(r.init()).toBe(false) // a re-initialize of the same session: nothing moves
    expect(r.rows()).toHaveLength(2)
    // the host follows a new session id in the same child: the SDK does not send its level set again, so b1 must stay
    expect(r.init('sess_main_2')).toBe(true)
    expect(r.rows().map((x) => [x.id, x.status, x.stoppable])).toEqual([['b1', 'running', true]])
    expect(r.tracker.snapshot(true)?.session_id).toBe('sess_main_2')
    expect(r.tracker.isStoppable('b1')).toBe(true)
    // a new child (the old one exited) starts empty, whatever the session id
    r.tracker.exited()
    expect(r.init('sess_main_3')).toBe(true)
    expect(r.rows()).toEqual([])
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

  test('a result message alone never ends a foreground subagent (only the host says a turn ended)', () => {
    const r = rig()
    r.init()
    r.say('task_started', { task_id: 'fg', description: 'review', is_backgrounded: false })
    expect(
      r.tracker.onMessage({ type: 'result', session_id: SESSION, origin: { kind: 'task-notification' } } as SdkMessage),
    ).toBe(false)
    expect(r.rows()[0]).toMatchObject({ id: 'fg', status: 'running', stoppable: true })
  })

  test('turnEnded leaves a foreground subagent that runs inside a live background task', () => {
    const r = rig()
    r.init()
    r.level([{ task_id: 'parent', task_type: 'local_agent', description: 'outer' }])
    r.say('task_started', {
      task_id: 'inner',
      description: 'inner',
      task_type: 'local_agent',
      parent_task_id: 'parent',
    })
    r.say('task_started', { task_id: 'lone', description: 'lone', task_type: 'local_agent' })
    r.tracker.turnEnded()
    expect(Object.fromEntries(r.rows().map((x) => [x.id, x.status]))).toEqual({
      parent: 'running',
      inner: 'running',
      lone: 'completed',
    })
    // once the parent has ended, the inner one is over with the next turn
    r.say('task_notification', { task_id: 'parent', status: 'completed' })
    r.tracker.turnEnded()
    expect(r.rows().find((x) => x.id === 'inner')?.status).toBe('completed')
  })

  test('an unknown row that is revived keeps no unknownAt, so it survives past 10 minutes', () => {
    for (const revive of ['updated', 'level', 'paused'] as const) {
      const r = rig()
      r.init()
      r.say('task_started', { task_id: 'b1', description: 'sleep', task_type: 'local_bash', is_backgrounded: true })
      r.advance(EDGE_ONLY_QUIET_MS + 1)
      expect(r.tracker.quiet(false)).toBe(true)
      expect(r.rows()[0]?.status).toBe('unknown')
      if (revive === 'updated') r.say('task_updated', { task_id: 'b1', patch: { status: 'running' } })
      else if (revive === 'paused') r.say('task_updated', { task_id: 'b1', patch: { status: 'paused' } })
      else r.level([shell('b1')])
      expect(r.rows()[0]?.status, revive).not.toBe('unknown')
      r.advance(AGENT_LIMITS.keepEndedMs + 60_000)
      if (revive === 'level') r.level([shell('b1')])
      expect(
        r.rows().map((x) => x.id),
        revive,
      ).toEqual(['b1'])
    }
  })

  test('a quiet-unknown row survives past 10 minutes while its child lives, and ages out only once the child is gone', () => {
    const r = rig()
    r.init()
    r.say('task_started', { task_id: 'b1', description: 'sleep', task_type: 'local_bash', is_backgrounded: true })
    r.advance(EDGE_ONLY_QUIET_MS + 1)
    expect(r.tracker.quiet(false)).toBe(true)
    r.advance(AGENT_LIMITS.keepEndedMs + 60_000)
    expect(r.rows()[0]).toMatchObject({ id: 'b1', status: 'unknown', stoppable: true })
    expect(r.tracker.isStoppable('b1')).toBe(true)
    expect(r.tracker.backgroundState().live).toBe(true)
    r.tracker.exited() // the clock for leaving starts when the child goes
    expect(r.rows()[0]).toMatchObject({ status: 'unknown', stoppable: false })
    r.advance(AGENT_LIMITS.keepEndedMs + 1)
    expect(r.rows()).toEqual([])
  })

  test('more live rows than the sheet lists are reported as unlisted, and live rows sort before ended ones', () => {
    const r = rig()
    r.init()
    r.say('task_started', { task_id: 'done', description: 'done', is_backgrounded: true })
    r.say('task_notification', { task_id: 'done', status: 'completed' })
    r.level(Array.from({ length: AGENT_LIMITS.rows }, (_, i) => shell(`t${i}`)))
    expect(r.tracker.backgroundState()).toEqual({ live: true, unlisted: false })
    r.level([...Array.from({ length: AGENT_LIMITS.rows + 1 }, (_, i) => shell(`t${i}`))])
    expect(r.tracker.backgroundState()).toEqual({ live: true, unlisted: true })
    expect(r.rows()).toHaveLength(AGENT_LIMITS.rows)
    expect(r.rows().every((x) => x.status === 'running')).toBe(true) // the ended one is the one that is not listed
  })

  test('ignores the later edges of a task task_started hid (ambient or skip_transcript)', () => {
    const r = rig()
    r.init()
    r.say('task_started', { task_id: 'quiet', description: 'watcher', ambient: true })
    r.say('task_started', { task_id: 'skip', description: 'no transcript', skip_transcript: true })
    for (const id of ['quiet', 'skip']) {
      r.say('task_progress', { task_id: id, description: 'x', usage: { total_tokens: 5 } })
      r.say('task_updated', { task_id: id, patch: { status: 'running' } })
      r.say('task_notification', { task_id: id, status: 'completed' })
      r.level([shell(id)]) // even a level entry that forgot its ambient flag
    }
    expect(r.rows()).toEqual([])
    r.say('task_started', { task_id: 'shown', description: 'a real one' })
    expect(r.rows().map((x) => x.id)).toEqual(['shown'])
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

  test('ignores messages that are not tasks, and unknown subtypes', () => {
    const r = rig()
    r.init()
    expect(r.tracker.onMessage({ type: 'assistant' } as SdkMessage)).toBe(false)
    expect(r.say('something_new', { task_id: 'a' })).toBe(false)
    expect(r.say('background_tasks_changed', { tasks: 'nope' })).toBe(false)
    expect(r.say('task_started', {})).toBe(false)
    expect(r.rows()).toEqual([])
  })

  describe('with no background_tasks_changed (an older CLI): edges only', () => {
    test('rows start and end by their edges, and no level set ends them', () => {
      const r = rig()
      r.init()
      r.say('task_started', { task_id: 'b1', description: 'sleep', task_type: 'local_bash', is_backgrounded: true })
      expect(r.rows()[0]).toMatchObject({ id: 'b1', kind: 'shell', status: 'running', stoppable: true })
      r.say('task_notification', { task_id: 'b1', status: 'completed' })
      expect(r.rows()[0]?.status).toBe('completed')
    })
    test('a live row goes unknown after the quiet window while Main is idle, never while it is busy, and comes back on a word', () => {
      const r = rig()
      r.init()
      r.say('task_started', { task_id: 'b1', description: 'sleep', task_type: 'local_bash', is_backgrounded: true })
      r.advance(EDGE_ONLY_QUIET_MS - 1)
      expect(r.tracker.quiet(false)).toBe(false)
      r.advance(2)
      expect(r.tracker.quiet(true)).toBe(false) // a running turn: the rows are not stale
      expect(r.tracker.quiet(false)).toBe(true)
      // its child still runs and a turn Stop no longer kills it: Stop must still reach it
      expect(r.rows()[0]).toMatchObject({ status: 'unknown', stoppable: true })
      expect(r.tracker.isStoppable('b1')).toBe(true)
      expect(r.tracker.backgroundState().live).toBe(true)
      expect(r.tracker.quiet(false)).toBe(false)
      r.tracker.exited() // the child is gone: now it is unknown for good
      expect(r.tracker.isStoppable('b1')).toBe(false)
      expect(r.rows()[0]).toMatchObject({ status: 'unknown', stoppable: false })
      r.init()
      r.say('task_started', { task_id: 'b1', description: 'sleep', task_type: 'local_bash', is_backgrounded: true })
      r.advance(EDGE_ONLY_QUIET_MS + 1)
      r.tracker.quiet(false)
      r.say('task_progress', { task_id: 'b1', description: 'sleep', usage: { total_tokens: 1 } })
      expect(r.rows()[0]).toMatchObject({ status: 'running', stoppable: true })
    })
    test('once a level message has come, silence no longer marks rows unknown', () => {
      const r = rig()
      r.init()
      r.level([shell('b1')])
      r.advance(EDGE_ONLY_QUIET_MS * 10)
      expect(r.tracker.quiet(false)).toBe(false)
      expect(r.rows()[0]?.status).toBe('running')
    })
  })
})
