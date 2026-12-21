// What ends with a session (#1663): every way a session's child ends asks the watch for the sweep that stops the jobs it detached, and
// the marker those jobs carry was recorded for that child when it was spawned. A session that holds a background task (#1660) asks for no
// sweep at all while it holds. Real runner as the supervisor builds it (wiring.ts), the fake SDK query, a spy in place of the watch, and a
// real `sleep` as the child (spawned through the SDK's own spawn option, as the stop tests do); the clock is moved by hand.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { type DescendantWatch, makeDescendantWatch } from '../../src/sdk-thread/descendants.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { bridgeProcs, bridgeRows, linuxWorld } from './marked-fakes.ts'

const START_TOKEN = process.platform === 'linux' ? /^linux:[0-9a-f]{12}:\d+$/ : /^utc:\d+$/

const MIN = 60_000
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'
const dirs: string[] = []
const pids: number[] = []
afterEach(() => {
  for (const p of pids.splice(0))
    try {
      process.kill(-p, 'SIGKILL')
    } catch {
      // gone
    }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const until = async (f: () => boolean, ms = 8000) => {
  for (let i = 0; i < ms / 25 && !f(); i++) await new Promise((r) => setTimeout(r, 25))
  return f()
}
const T = (id: string): WorkerThread => ({
  ...FAKE_THREAD,
  id,
  cwd: realpathSync(tmpdir()),
  runtime: 'sdk',
  idleParkMin: 30,
})

/** A watch that writes down what it is asked and answers `gone`; or, given a real one, passes every call on to it. */
function spyWatch(inner?: DescendantWatch) {
  const tracks: Array<{ pid: number; start: string; marker: string | undefined }> = []
  const sweeps: Array<{ pid: number; start: string }> = []
  const watch: DescendantWatch = {
    track: (pid, start = '', audit, report, marker) => {
      tracks.push({ pid, start, marker })
      inner?.track(pid, start, audit, report, marker)
    },
    refresh: (pid, start = '') => inner?.refresh(pid, start) ?? Promise.resolve(),
    sweep: async (pid, start = '') => {
      sweeps.push({ pid, start })
      return inner ? inner.sweep(pid, start) : 'gone'
    },
    poll: () => inner?.poll() ?? Promise.resolve(),
    tracking: (pid, start = '') => inner?.tracking(pid, start) ?? false,
  }
  return { watch, tracks, sweeps }
}

function rig(o: { threads?: WorkerThread[]; fake?: Parameters<typeof fakeSdkQuery>[0]; inner?: DescendantWatch } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-marked-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery(o.fake ?? {})
  const spy = spyWatch(o.inner)
  const threads = o.threads ?? [T('trip')]
  const leaders = new Map<string, number[]>()
  let maxLive: number | null = null
  const queryFn: SdkQueryFn = (p) => {
    const spawn = p.options.spawnClaudeCodeProcess
    if (!spawn) throw new Error('the options carry no spawnClaudeCodeProcess')
    const env = p.options.env as Record<string, string>
    const proc = spawn({
      command: 'sleep',
      args: ['300'],
      cwd: p.options.cwd as string,
      env: { ...env, PATH: process.env.PATH ?? '/usr/bin' },
      signal: new AbortController().signal,
    }) as unknown as { pid: number }
    const id = env.TALOS_APP_WORKER_THREAD as string
    leaders.set(id, [...(leaders.get(id) ?? []), proc.pid])
    pids.push(proc.pid)
    return sdk.queryFn(p as never) as never
  }
  const w = createSdkRunner({
    home,
    threads: () => threads,
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    loginEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin', HOME: '/home/alex' }),
    sealOk: () => true,
    sessionSaved: () => false,
    newSessionId: () => crypto.randomUUID(),
    maxLive: () => maxLive,
    liveElsewhere: () => 0,
    audit: () => undefined,
    post: async () => 'sent',
    clock,
    queryFn,
    options: { realFile: (p) => p },
    bounds: { interruptMs: 150, initMs: 400, termMs: 300, killMs: 3000, graceMs: 0 },
    proc: { watch: spy.watch },
  })
  const pass = async (ms: number) => {
    clock.set(clock.now() + ms)
    clock.advance(0)
    await flush()
  }
  const idle = async () => {
    sdk.last().finishTurn()
    await flush()
    expect(w.runner.stateOf('trip')).toBe('idle')
  }
  const say = async (m: Record<string, unknown>) => {
    sdk.last().say({ session_id: SESSION, ...m } as never)
    await flush()
  }
  const level = (...ids: string[]) =>
    say({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash', description: 'sleep 3600' })),
    })
  const start = async (id = 'trip') => {
    await w.runner.notify(id)
    await flush()
  }
  return {
    home,
    clock,
    sdk,
    w,
    spy,
    threads,
    leaders,
    pass,
    idle,
    say,
    level,
    start,
    setMax: (n: number | null) => {
      maxLive = n
    },
  }
}
type Rig = ReturnType<typeof rig>

const MARKER_ENTRY = /^TALOS_SDK_CLI=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

describe('every end of a session’s child asks for the sweep, with the marker recorded for that child', () => {
  const paths: Array<[string, (x: Rig) => Promise<void>, string?]> = [
    [
      'idle park',
      async (x) => {
        await x.idle()
        await x.pass(30 * MIN)
      },
    ],
    [
      'cap park',
      async (x) => {
        await x.idle()
        x.setMax(1)
        await x.w.runner.notify('work')
      },
    ],
    [
      'update',
      async (x) => {
        await x.idle()
        ;(x.threads[0] as { model: string }).model = 'a-different-model'
        await x.w.runner.notify('trip')
      },
    ],
    [
      'owner park',
      async (x) => {
        await x.idle()
        await x.w.runner.park('trip', 'owner')
      },
    ],
    ['Stop', (x) => x.w.runner.stop('trip')],
    ['restart', async (x) => void (await x.w.runner.restart('trip', false))],
    [
      'crash or stream end',
      async (x) => {
        x.sdk.children[0]?.exit(1)
      },
    ],
    [
      'drain (detach)',
      async (x) => {
        x.w.runner.detach()
      },
    ],
    [
      'switch-out',
      async (x) => {
        await x.idle()
        ;(x.threads[0] as { runtime: string }).runtime = 'cli'
        await x.w.runner.switchOut('trip')
      },
    ],
    ['failed start', async () => undefined],
  ]

  it.each(paths)('%s', async (name, drive) => {
    const failed = name === 'failed start'
    const x = rig({ threads: [T('trip'), T('work')], ...(failed ? { fake: { initFails: 'boom' } } : {}) })
    await x.start()
    const first = x.leaders.get('trip')?.[0] as number
    expect(first).toBeGreaterThan(1)
    await drive(x)
    expect(await until(() => x.spy.sweeps.some((s) => s.pid === first))).toBe(true)
    const tracked = x.spy.tracks.find((t) => t.pid === first)
    expect(tracked?.marker).toMatch(MARKER_ENTRY)
    // The real start token of this platform (proc-identity.ts processStartTime): Linux reads /proc, macOS ps's lstart in UTC.
    expect(tracked?.start).toMatch(START_TOKEN)
    expect(x.spy.sweeps.find((s) => s.pid === first)?.start).toBe(tracked?.start as string)
  })

  it('two children get two different markers', async () => {
    const x = rig()
    await x.start()
    x.sdk.children[0]?.exit(1)
    await flush()
    expect(await until(() => x.spy.sweeps.length >= 1)).toBe(true)
    await x.pass(MIN) // the runner starts the session again
    expect(await until(() => x.spy.tracks.length >= 2)).toBe(true)
    expect(new Set(x.spy.tracks.map((t) => t.marker)).size).toBe(x.spy.tracks.length)
  })
})

describe('a session that holds a background task (#1660) is not swept while it lives', () => {
  it('an idle fire that finds a live task makes no sweep and no marked scan; the sweep comes with the park', async () => {
    const marks = linuxWorld(bridgeProcs())
    const inner = makeDescendantWatch({ read: async () => bridgeRows(), marks, pollMs: 1_000_000, confirmMs: 0 })
    const x = rig({ inner })
    await x.start()
    await x.level('t1')
    await x.idle()
    await x.pass(30 * MIN) // the idle fire: a task is live
    await x.pass(3 * 60 * MIN)
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    expect(x.spy.sweeps).toEqual([])
    expect(marks.environReads).toEqual([])
    await x.level() // the task ended
    await x.pass(30 * MIN)
    expect(await until(() => x.w.runner.stateOf('trip') === 'parked')).toBe(true)
    expect(await until(() => x.spy.sweeps.length === 1)).toBe(true)
  })
})
