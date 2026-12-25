// reachThread's routing is the supervisor gate for every runtime (stale heartbeat or workers_supported=false falls back). Each
// fallback carries a `why` so the log names the real cause; this file pins those names and that the routing did not move.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  test('workers_supported=false (the owner switch) falls back for an sdk thread the hub hears', () => {
    const f = file({ runtime: 'sdk' })
    f.supervisor.workers_supported = false
    expect(reach(f, true)).toMatchObject({ to: 'fallback', why: 'workers_off' })
  })

  test('a stop the owner asked for names its reason', () => {
    const f = file({ state: 'stopping' })
    ;(f.threads.talos as { stopped_why?: string }).stopped_why = 'owner'
    expect(reach(f, true)).toMatchObject({ to: 'fallback', why: 'stopping_owner' })
  })

  test.each(['idle', 'cap'])('a message while an sdk thread goes to sleep (%s) starts it again', (stopped_why) => {
    const f = file({ runtime: 'sdk', state: 'stopping' })
    Object.assign(f.threads.talos as object, { stopped_why })
    expect(reach(f, true)).toEqual({ to: 'worker', thread: 'talos', cold: true })
  })
})

// #2422: a start refused only because the thread's folder was not there is tried again by the next message once a folder is there
describe('reachThread for an sdk thread whose folder was missing at its start', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const place = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'talos-reach-')))
    dirs.push(base)
    return base
  }
  const gone = (cwd: string, o: { runtime?: 'sdk'; detail?: string; code?: string } = { runtime: 'sdk' }) => {
    const f = file({ state: 'failed', ...(o.runtime ? { runtime: o.runtime } : {}) })
    Object.assign(f.threads.talos as object, {
      cwd,
      error: {
        code: o.code ?? 'start_failed',
        detail: o.detail ?? `the folder ${cwd} cannot be resolved, so no session starts`,
        at: new Date(NOW).toISOString(),
      },
    })
    return f
  }
  const reachIn = (f: WorkersReadT, opts: { cwd?: string; main?: string; governor?: 'ok' | 'paused' } = {}) => {
    const c = {
      ...ctx,
      config: {
        ...ctx.config,
        config: { threads: [{ id: 'talos', ...(opts.cwd ? { session_opts: { cwd: opts.cwd } } : {}) }] },
      },
      ...(opts.main ? { mainSession: { folder: () => opts.main } } : {}),
    } as unknown as BridgeContext
    return reachThread(
      {
        ctx: c,
        file: f,
        hears: false,
        governor: () => ({ state: opts.governor ?? 'ok' }),
        notes: new HubLiveNotes(),
      },
      'talos',
    )
  }

  test('the folder is back: the message starts the session', () => {
    const cwd = join(place(), 'trip')
    mkdirSync(cwd)
    expect(reachIn(gone(cwd), { cwd })).toEqual({ to: 'worker', thread: 'talos', cold: true })
  })

  test('the thread was given another folder, or its own was cleared: that folder decides', () => {
    const base = place()
    const old = join(base, 'old')
    expect(reachIn(gone(old), { cwd: base })).toMatchObject({ to: 'worker', cold: true })
    expect(reachIn(gone(old), { main: base })).toMatchObject({ to: 'worker', cold: true })
    mkdirSync(old)
    expect(reachIn(gone(old), { cwd: join(base, 'new') })).toMatchObject({ to: 'fallback' })
  })

  test('the plan limits still hold the start back', () => {
    const cwd = place()
    expect(reachIn(gone(cwd), { cwd, governor: 'paused' })).toMatchObject({ to: 'fallback', reason: 'usage_governor' })
  })
})
