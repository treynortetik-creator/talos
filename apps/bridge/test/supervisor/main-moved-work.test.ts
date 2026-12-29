// A command SDK Main moved to the background (#1660) must stay known as OURS while it runs: the steer-move class keeps the tool_use ids it
// moved, the tracker joins them to the task through `task_started.tool_use_id`, and the host counts them (never the agent's own background
// commands) into the live file, with the thread the last turn answered. Real classes, the SDK's own message shapes, a stub child.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import type { SdkMessage, SdkQuery } from '../../src/sdk-thread/port.ts'
import { MainAgentsHost } from '../../src/supervisor/main-agents-host.ts'
import { MainSteerMove } from '../../src/supervisor/main-steer-move.ts'

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
const started = (task: string, tool: string, over: Record<string, unknown> = {}) => ({
  type: 'system',
  subtype: 'task_started',
  session_id: 's1',
  task_id: task,
  tool_use_id: tool,
  task_type: 'local_bash',
  description: `sleep for ${task}`,
  is_backgrounded: false,
  ...over,
})
const level = (...ids: string[]) => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  session_id: 's1',
  tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash', description: task_id })),
})
const init = { type: 'system', subtype: 'init', session_id: 's1' }

describe('the steer-move class keeps what it moved', () => {
  const call = (id: string, input: Record<string, unknown> = {}): SdkMessage => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input }] },
  })
  test('a command remains tracked if the owner wrote again before the SDK answered', async () => {
    const clock = fakeClock()
    const state = { pointer: 'p-1' as string | undefined }
    const move = new MainSteerMove({
      clock,
      audit: () => {},
      pointer: () => state.pointer,
      taken: () => {
        state.pointer = undefined
      },
      cardOpen: () => false,
      live: () => true,
    })
    const answer = Promise.withResolvers<boolean>()
    const child = { backgroundTasks: () => answer.promise } as unknown as SdkQuery
    move.message(call('t1'), child)
    move.queued()
    clock.advance(3_000)
    state.pointer = 'p-2' // the owner wrote again before the CLI answered
    move.queued()
    answer.resolve(true)
    await flush()
    expect([...move.movedIds()]).toEqual(['t1'])
  })
})

describe('the host counts, carries the thread and stops only what was moved', () => {
  function rig() {
    const dir = mkdtempSync(join(tmpdir(), 'talos-moved-work-'))
    const moved = new Set<string>()
    const stopped: string[] = []
    const host = new MainAgentsHost({
      file: join(dir, 'talos-main-agents.json'),
      wallMs: () => 1_000_000,
      monoMs: () => 1_000_000,
      epoch: () => 'epoch-1',
      audit: () => {},
      moved: () => moved,
      home: dir,
    })
    const child = {
      stopTask: async (id: string) => {
        stopped.push(id)
      },
    } as unknown as SdkQuery
    const say = (m: Record<string, unknown>) => host.message(m as unknown as SdkMessage, child)
    say(init)
    return { host, moved, stopped, child, say }
  }

  test('two moved commands count as two, and a Stop ends both and a dev server survives', async () => {
    const r = rig()
    r.say(started('task-1', 'toolu_1'))
    r.say(started('task-2', 'toolu_2'))
    r.say(started('task-dev', 'toolu_dev', { is_backgrounded: true }))
    r.say(level('task-1', 'task-2', 'task-dev'))
    r.moved.add('toolu_1')
    r.moved.add('toolu_2')
    expect(r.host.liveFields()).toMatchObject({ tasks: 3, taskStartedAt: 1_000_000, moved: 2 })
    expect(await r.host.stopMoved(r.child)).toEqual({ stopped: 2, failed: 0 })
    expect(r.stopped.sort()).toEqual(['task-1', 'task-2'])
    expect(r.stopped).not.toContain('task-dev')
  })
})
