// MainAgentsHost: the host's file for the bridge. Its write throttle and refresh run on the monotonic clock; the wall clock is
// only the file's `at`, so a wall jump (a time sync, a sleep) can neither stall the refresh nor flood the disk.
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAIN_AGENTS_REFRESH_MS, MAIN_AGENTS_WRITE_MS } from '../../src/main-wake.ts'
import type { SdkMessage, SdkQuery } from '../../src/sdk-thread/port.ts'
import { MainAgentsHost } from '../../src/supervisor/main-agents-host.ts'
import { EDGE_ONLY_QUIET_MS } from '../../src/supervisor/main-task-tracker.ts'

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'talos-agents-host-'))
  const file = join(dir, 'talos-main-agents.json')
  let wall = Date.parse('2030-05-06T10:00:00.000Z')
  let mono = 1_000_000
  const host = new MainAgentsHost({ file, wallMs: () => wall, monoMs: () => mono, epoch: () => 'e1', audit: () => {} })
  const child = { stopTask: async () => {} } as unknown as SdkQuery
  const say = (m: Record<string, unknown>) =>
    host.message({ type: 'system', session_id: 's1', ...m } as SdkMessage, child)
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as { at: number; snapshot: { rows: Array<{ id: string }> } }
  return {
    host,
    say,
    read,
    file,
    wall: (ms: number) => {
      wall += ms
    },
    mono: (ms: number) => {
      mono += ms
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('a backward wall jump neither stalls the refresh nor lets a change skip the throttle', () => {
  const r = rig()
  try {
    r.say({ subtype: 'init' })
    const first = r.read().at
    r.wall(-3_600_000) // the wall clock goes back an hour
    r.mono(MAIN_AGENTS_REFRESH_MS)
    r.host.tick(false)
    expect(r.read().at).toBe(first - 3_600_000) // refreshed: `at` is the (jumped) wall time, the beat is the monotonic one
    // a change inside the write window waits for it, whatever the wall says
    r.wall(7_200_000)
    r.say({
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'x' }],
    })
    expect(r.read().snapshot.rows).toEqual([])
    r.mono(MAIN_AGENTS_WRITE_MS)
    r.host.tick(false)
    expect(r.read().snapshot.rows.map((x) => x.id)).toEqual(['b1'])
  } finally {
    r.done()
  }
})

test('a forward wall jump does not make a refresh or a write due early', () => {
  const r = rig()
  try {
    r.say({ subtype: 'init' })
    const first = r.read().at
    r.wall(3_600_000)
    r.host.tick(false)
    expect(r.read().at).toBe(first) // nothing due: no write
    r.say({
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'x' }],
    })
    expect(r.read().snapshot.rows).toEqual([])
  } finally {
    r.done()
  }
})

test('the host says the turn ended: a foreground subagent is over, a background task is not, and the Stop answer can tell', () => {
  const r = rig()
  try {
    r.say({ subtype: 'init' })
    r.mono(MAIN_AGENTS_WRITE_MS)
    r.say({ subtype: 'task_started', task_id: 'fg', description: 'review', is_backgrounded: false })
    expect(r.host.backgroundState().live).toBe(false) // a foreground subagent alone: nothing a turn Stop leaves running
    r.mono(MAIN_AGENTS_WRITE_MS)
    r.say({
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'x' }],
    })
    expect(r.host.backgroundState().live).toBe(true)
    r.mono(MAIN_AGENTS_WRITE_MS)
    r.host.turnEnded()
    const rows = r.read().snapshot.rows as unknown as Array<{ id: string; status: string; stoppable: boolean }>
    expect(rows.find((x) => x.id === 'fg')).toMatchObject({ status: 'completed', stoppable: false })
    expect(rows.find((x) => x.id === 'b1')).toMatchObject({ status: 'running', stoppable: true })
  } finally {
    r.done()
  }
})

test('a row the quiet rule marked unknown is still stopped while the child runs, and not once it has exited', async () => {
  const r = rig()
  try {
    const stopped: string[] = []
    const child = { stopTask: async (id: string) => void stopped.push(id) } as unknown as SdkQuery
    r.host.message({ type: 'system', subtype: 'init', session_id: 's1' } as SdkMessage, child)
    r.mono(MAIN_AGENTS_WRITE_MS)
    r.host.message(
      {
        type: 'system',
        subtype: 'task_started',
        session_id: 's1',
        task_id: 'b1',
        description: 'x',
        is_backgrounded: true,
      } as SdkMessage,
      child,
    )
    r.wall(EDGE_ONLY_QUIET_MS + 1)
    r.mono(MAIN_AGENTS_WRITE_MS)
    r.host.tick(false)
    expect((r.read().snapshot.rows as unknown as Array<{ status: string; stoppable: boolean }>)[0]).toMatchObject({
      status: 'unknown',
      stoppable: true,
    })
    expect(await r.host.stop(child, 'b1')).toBe(true)
    expect(stopped).toEqual(['b1'])
    r.host.exited()
    expect(await r.host.stop(child, 'b1')).toBe(false)
    expect(stopped).toEqual(['b1'])
  } finally {
    r.done()
  }
})
