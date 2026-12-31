import { expect, test } from 'bun:test'
import { readWorkersFile, type WorkersReadT } from '@talos-app/protocol'
import type { BridgeContext } from '../src/context.ts'
import { HubLiveNotes, reachThread } from '../src/router/reach.ts'
import { supervisorStatus } from '../src/tools/session-status.ts'

const NOW = Date.parse('2026-12-20T12:05:00.000Z')
const threads = ['sdk', 'cli'].map((runtime) => ({ id: runtime, session: 'dedicated', runtime }))
const ctx = {
  clock: { now: () => NOW },
  log: { info: () => {}, warn: () => {} },
  config: {
    config: { dedicated: { enabled: true }, threads },
    thread: (id: string) => threads.find((t) => t.id === id),
  },
} as unknown as BridgeContext

function file(entries: object, sdk_only = false) {
  const supervisor = { pid: 1, heartbeat_at: new Date(NOW).toISOString(), workers_supported: true, sdk_only }
  return readWorkersFile(JSON.stringify({ v: 1, supervisor, threads: entries }))!
}

const reach = (f: WorkersReadT, id: string, hears = false) =>
  reachThread({ ctx, file: f, hears, governor: () => ({ state: 'ok' }), notes: new HubLiveNotes() }, id)

test.each(['idle', 'cap'])('a message while an sdk thread goes to sleep (%s) starts it again', (stopped_why) => {
  const sdk = { state: 'stopping', stopped_why, runtime: 'sdk', tmux: 't-sdk', pane_pid: 4242, cwd: '/work' }
  expect(reach(file({ sdk }), 'sdk', true)).toEqual({ to: 'worker', thread: 'sdk', cold: true })
})

test('a Mac without a terminal can start a background thread, but never a pane or a stale session', () => {
  const f = file({}, true)
  expect(supervisorStatus(ctx, f)).toMatchObject({ running: true, note: expect.stringContaining('terminal') })
  expect(reach(f, 'sdk')).toEqual({ to: 'worker', thread: 'sdk', cold: true })
  expect(reach(f, 'cli')).toMatchObject({ to: 'fallback', why: 'no_tmux' })
  f.supervisor.heartbeat_at = new Date(0).toISOString()
  expect(reach(f, 'sdk')).toMatchObject({ to: 'fallback', why: 'supervisor_stale' })
  expect(supervisorStatus(ctx, f).note).toContain('or it is open')
})
