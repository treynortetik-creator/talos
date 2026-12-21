// reachThread's routing is the supervisor gate for every runtime (stale heartbeat or workers_supported=false falls back). Each
// fallback carries a `why` so the log names the real cause; this file pins those names and that the routing did not move.
import { describe, expect, test } from 'bun:test'
import type { WorkersReadT } from '@talos-app/protocol'
import type { BridgeContext } from '../src/context.ts'
import { HubLiveNotes, reachThread } from '../src/router/reach.ts'

const NOW = Date.parse('2026-12-20T12:05:00.000Z')
const ctx = {
  clock: { now: () => NOW },
  log: { info: () => {}, warn: () => {} },
  config: { config: {}, thread: () => undefined, sdkDefault: false },
} as unknown as BridgeContext

function file(o: { runtime?: 'sdk'; state?: string; stale?: boolean; sessionId?: string }): WorkersReadT {
  return {
    v: 1,
    supervisor: {
      pid: 1,
      heartbeat_at: new Date(NOW - (o.stale ? 120_000 : 1_000)).toISOString(),
      workers_supported: true,
      reads_control: true,
    },
    threads: {
      talos: {
        state: o.state ?? 'live',
        session_id: o.sessionId ?? '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
        tmux: 't-talos',
        pane_pid: 4242,
        cwd: '/home/alex/w',
        restarts: [],
        error: null,
        ...(o.runtime ? { runtime: o.runtime } : {}),
      },
    },
    unavailable: [],
  } as unknown as WorkersReadT
}

const reach = (f: WorkersReadT | null, hears: boolean) =>
  reachThread({ ctx, file: f, hears, governor: () => ({ state: 'ok' }), notes: new HubLiveNotes() }, 'talos')

describe('reachThread for a schedule on a thread with a live session', () => {
  test('sdk thread, hub hears it, heartbeat lapsed: still a fallback (routing is the supervisor gate, unchanged)', () => {
    const d = reach(file({ runtime: 'sdk', stale: true }), true)
    expect(d).toMatchObject({ to: 'fallback', reason: 'worker_unavailable', why: 'supervisor_stale' })
  })

  test('workers_supported=false (the owner switch) falls back for an sdk thread the hub hears', () => {
    const f = file({ runtime: 'sdk' })
    f.supervisor.workers_supported = false
    expect(reach(f, true)).toMatchObject({ to: 'fallback', why: 'workers_off' })
  })

  test('sdk thread, heartbeat lapsed, nothing connected: still a fallback, and it says why', () => {
    const d = reach(file({ runtime: 'sdk', stale: true }), false)
    expect(d).toMatchObject({ to: 'fallback', reason: 'worker_unavailable', why: 'supervisor_stale' })
  })

  test('a pane (cli) thread with a lapsed heartbeat falls back', () => {
    const d = reach(file({ stale: true }), true)
    expect(d).toMatchObject({ to: 'fallback', why: 'supervisor_stale' })
  })

  test('no workers file at all names itself', () => {
    expect(reach(null, true)).toMatchObject({ to: 'fallback', why: 'no_workers_file' })
  })

  test('a stop the owner asked for names its reason', () => {
    const f = file({ state: 'stopping' })
    ;(f.threads.talos as { stopped_why?: string }).stopped_why = 'owner'
    expect(reach(f, true)).toMatchObject({ to: 'fallback', why: 'stopping_owner' })
  })
})
