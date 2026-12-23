// A command SDK Main moved to the background (#1660) must stay known as OURS while it runs: the steer-move class keeps the tool_use ids it
// moved, the tracker joins them to the task through `task_started.tool_use_id`, and the host counts them (never the agent's own background
// commands) into the live file, with the thread the last turn answered. Real classes, the SDK's own message shapes, a stub child.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { MAIN_TURN_THREAD_FILE } from '../../src/main-wake.ts'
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
  function rig(answers: boolean[]) {
    const clock = fakeClock()
    const asked: string[] = []
    const state = { pointer: 'p-1' as string | undefined }
    const make = () =>
      ({
        backgroundTasks: async (id?: string) => {
          asked.push(id ?? '')
          return answers[Math.min(asked.length - 1, answers.length - 1)] ?? false
        },
      }) as unknown as SdkQuery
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
    const wait = async (ms: number) => {
      clock.advance(ms)
      await flush()
    }
    return { move, state, wait, make, asked }
  }

  test('a yes that comes after the pointer was taken is still recorded: the command runs on', async () => {
    const clock = fakeClock()
    const state = { pointer: 'p-1' as string | undefined }
    let answer: (v: boolean) => void = () => {}
    const child = { backgroundTasks: () => new Promise<boolean>((res) => (answer = res)) } as unknown as SdkQuery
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
    move.message(call('t1'), child)
    move.queued()
    clock.advance(3_000)
    await flush()
    state.pointer = 'p-2' // the owner wrote again before the CLI answered
    move.queued()
    answer(true)
    await flush()
    expect([...move.movedIds()]).toEqual(['t1'])
  })

  test('a command the agent itself put in the background is never asked about, so never kept', async () => {
    const r = rig([true])
    const child = r.make()
    r.move.message(call('t-dev', { run_in_background: true }), child)
    r.move.queued()
    await r.wait(5_000)
    expect(r.asked).toEqual([])
    expect([...r.move.movedIds()]).toEqual([])
  })
})

describe('the host counts, carries the thread and stops only what was moved', () => {
  function rig() {
    const dir = mkdtempSync(join(tmpdir(), 'talos-moved-work-'))
    let wall = Date.parse('2030-05-06T10:00:00.000Z')
    let mono = 1_000_000
    let epoch = 'epoch-1'
    const moved = new Set<string>()
    const stopped: string[] = []
    const host = new MainAgentsHost({
      file: join(dir, 'talos-main-agents.json'),
      wallMs: () => wall,
      monoMs: () => mono,
      epoch: () => epoch,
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
    const noteThread = (thread: string) => {
      writeJsonAtomic(join(dir, MAIN_TURN_THREAD_FILE), { epoch, thread })
    }
    return {
      host,
      moved,
      stopped,
      child,
      say,
      noteThread,
      newEpoch: (e: string) => {
        epoch = e
      },
      tick: (ms = 3_000) => {
        wall += ms
        mono += ms * 1000
        return host.tick(false)
      },
    }
  }

  test('two moved commands count as two, and a Stop ends both and a dev server survives', async () => {
    const r = rig()
    r.say(started('task-1', 'toolu_1'))
    r.say(started('task-2', 'toolu_2'))
    r.say(started('task-dev', 'toolu_dev', { is_backgrounded: true }))
    r.say(level('task-1', 'task-2', 'task-dev'))
    r.moved.add('toolu_1')
    r.moved.add('toolu_2')
    expect(r.host.liveFields()).toMatchObject({ tasks: 3, moved: 2 })
    expect(await r.host.stopMoved(r.child)).toEqual({ stopped: 2, failed: 0 })
    expect(r.stopped.sort()).toEqual(['task-1', 'task-2'])
    expect(r.stopped).not.toContain('task-dev')
  })
})
