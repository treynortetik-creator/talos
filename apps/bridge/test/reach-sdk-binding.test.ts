import { expect, test } from 'bun:test'
import type { WorkersReadT } from '@talos-app/protocol'
import type { BridgeContext } from '../src/context.ts'
import { HubLiveNotes, reachThread } from '../src/router/reach.ts'

const NOW = Date.parse('2026-12-20T12:05:00.000Z')
const ctx = {
  clock: { now: () => NOW },
  log: { info: () => {}, warn: () => {} },
  config: { config: {}, thread: () => undefined, sdkDefault: false },
} as unknown as BridgeContext

function file(): WorkersReadT {
  return {
    v: 1,
    supervisor: {
      pid: 1,
      heartbeat_at: new Date(NOW - 1_000).toISOString(),
      workers_supported: true,
      reads_control: true,
    },
    threads: {
      talos: {
        state: 'stopping',
        session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
        tmux: 't-talos',
        pane_pid: 4242,
        cwd: '/home/alex/w',
        restarts: [],
        error: null,
        runtime: 'sdk',
      },
    },
    unavailable: [],
  } as unknown as WorkersReadT
}

const reach = (f: WorkersReadT | null, hears: boolean) =>
  reachThread({ ctx, file: f, hears, governor: () => ({ state: 'ok' }), notes: new HubLiveNotes() }, 'talos')

test.each(['idle', 'cap'])('a message while an sdk thread goes to sleep (%s) starts it again', (stopped_why) => {
  const f = file()
  Object.assign(f.threads.talos as object, { stopped_why })
  expect(reach(f, true)).toEqual({ to: 'worker', thread: 'talos', cold: true })
})
