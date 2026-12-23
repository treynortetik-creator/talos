// MainAgentsHost: the host's file for the bridge. Its write throttle and refresh run on the monotonic clock; the wall clock is
// only the file's `at`, so a wall jump (a time sync, a sleep) can neither stall the refresh nor flood the disk.
import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAIN_AGENTS_WRITE_MS } from '../../src/main-wake.ts'
import type { SdkMessage, SdkQuery } from '../../src/sdk-thread/port.ts'
import { MainAgentsHost } from '../../src/supervisor/main-agents-host.ts'

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'talos-agents-host-'))
  const file = join(dir, 'talos-main-agents.json')
  let wall = Date.parse('2030-05-06T10:00:00.000Z')
  let mono = 1_000_000
  const moved = new Set<string>()
  const host = new MainAgentsHost({
    file,
    wallMs: () => wall,
    monoMs: () => mono,
    epoch: () => 'e1',
    audit: () => {},
    moved: () => moved,
    home: dir,
  })
  const child = { stopTask: async () => {} } as unknown as SdkQuery
  const say = (m: Record<string, unknown>) =>
    host.message({ type: 'system', session_id: 's1', ...m } as SdkMessage, child)
  const read = () => JSON.parse(readFileSync(file, 'utf8')) as { at: number; snapshot: { rows: Array<{ id: string }> } }
  return {
    host,
    moved,
    dir,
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
