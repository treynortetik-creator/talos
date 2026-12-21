// Stopping an SDK session is bounded (F1): interrupt() has a limit, then close(), then SIGTERM and SIGKILL to the child's own process
// GROUP, and the stop waits until the group is gone (close() is never taken for the child's exit). A child that never answers an
// interrupt, ignores SIGTERM or never finishes starting costs only that thread: sdk.tick goes on for the others. The stand-in is `sh`
// with a `sleep` under it, spawned through the SDK's own spawn option; no model, no sign-in.
import { afterEach, describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeSdkQuery } from '@talos-app/testkit'
import { processStartTime } from '../../src/proc-identity.ts'
import { makeDescendantWatch, type ProcessRow } from '../../src/sdk-thread/descendants.ts'
import { stopGroup } from '../../src/sdk-thread/group.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore, sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { createSdkRunner, detachedTick } from '../../src/sdk-thread/wiring.ts'
import { signalOwnGroup } from '../../src/supervisor/proc.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'
import { takeHandoff } from '../../src/worker-lifecycle/index.ts'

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

const groupGone = (pid: number): boolean => {
  try {
    process.kill(-pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH'
  }
}
const real = {
  now: () => Date.now(),
  setTimeout: (f: () => void, ms: number) => setTimeout(f, ms),
  clearTimeout: (t: unknown) => clearTimeout(t as never),
}
const BOUNDS = { interruptMs: 150, initMs: 400, termMs: 300, killMs: 3000, graceMs: 0 }
const STUBBORN = ['sh', '-c', 'trap "" TERM; sleep 300 & wait'] // ignores SIGTERM, with a child that does too
const wedged = (cmd: string[], o: Parameters<typeof fakeSdkQuery>[0]) => {
  const sdk = fakeSdkQuery(o)
  const leaders = new Map<string, number>()
  const queryFn: SdkQueryFn = (p) => {
    const spawn = p.options.spawnClaudeCodeProcess
    if (!spawn) throw new Error('the options carry no spawnClaudeCodeProcess')
    const env = p.options.env as Record<string, string>
    const proc = spawn({
      command: cmd[0] as string,
      args: cmd.slice(1),
      cwd: p.options.cwd as string,
      env,
      signal: new AbortController().signal,
    })
    leaders.set(env.TALOS_APP_WORKER_THREAD as string, (proc as unknown as { pid: number }).pid)
    pids.push((proc as unknown as { pid: number }).pid)
    return sdk.queryFn(p as never) as never
  }
  return { sdk, queryFn, leaders }
}

function rig(
  threads: WorkerThread[],
  cmd: string[],
  o: Parameters<typeof fakeSdkQuery>[0],
  bounds: typeof BOUNDS = BOUNDS,
  extra: Record<string, unknown> = {},
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkstop-')))
  dirs.push(home)
  const fake = wedged(cmd, o)
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads: () => threads,
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    post: async () => 'sent',
    loginEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin' }),
    sessionSaved: () => false,
    newSessionId: () => crypto.randomUUID(),
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: (e, f) => void audits.push([e, f]),
    clock: real,
    queryFn: fake.queryFn,
    options: { realFile: (p) => p },
    bounds,
    ...extra,
  })
  const wake = (thread: string) =>
    writeWake(home, {
      v: 1,
      thread_id: thread,
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: new Date().toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  return { home, fake, w, audits, wake }
}

// The folder as the runner resolves it (wantedFolder): a temp folder reached through a link (macOS's /var/folders is /private/var/folders)
// would read as a moved folder right after the start, and the runner would park the session.
const T = (id: string): WorkerThread => ({ ...FAKE_THREAD, id, cwd: realpathSync(tmpdir()), runtime: 'sdk' })

describe('a bounded stop', () => {
  it('ends the group by SIGKILL when the interrupt never answers and SIGTERM is ignored, and waits until it is gone', async () => {
    const x = rig([T('trip')], STUBBORN, { interruptNever: true })
    await x.w.runner.notify('trip')
    const leader = x.fake.leaders.get('trip') as number
    expect(groupGone(leader)).toBe(false)
    const t0 = Date.now()
    await x.w.runner.stop('trip')
    expect(Date.now() - t0).toBeLessThan(BOUNDS.interruptMs + BOUNDS.termMs + 2500)
    // close() has long since ended the stream: the stop did not return on that, but when the group was gone
    expect(x.fake.sdk.last().closed).toBe(true)
    expect(groupGone(leader)).toBe(true)
    expect(x.w.runner.stateOf('trip')).toBe('off')
    expect(x.w.runner.entryOf('trip')?.pane_pid).toBe(0)
  })

  it.each(['no identities', 'failed read', 'lingering identity'])(
    'keeps an owed message during group cleanup with %s',
    async (scenario) => {
      let rows: ProcessRow[] = []
      const watch = makeDescendantWatch({ read: async () => rows, kill: () => {}, pollMs: 1_000_000 })
      const x = rig([T('trip')], ['sleep', '300'], { interruptNever: true }, BOUNDS, { proc: { watch } })
      await x.w.runner.notify('trip')
      const leader = x.fake.leaders.get('trip')!
      const start = processStartTime(leader)!
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(watch.tracking(leader, start)).toBe(true)
      if (scenario !== 'no identities') {
        rows = [{ pid: 2 ** 25, ppid: leader, pgid: 2 ** 25, started: 'recorded' }]
        await watch.refresh(leader, start)
        if (scenario === 'failed read') rows = []
      }
      const stopping = x.w.runner.stop('trip')
      expect(x.w.runner.stateOf('trip')).toBe('stopping')
      await x.w.runner.notify('trip')
      await stopping
      expect(groupGone(leader)).toBe(true)
      expect(x.w.runner.stateOf('trip')).toBe('off')
      // a table that could not be read is read again later, even with nothing recorded: the jobs that carry the marker are looked for then (#1663)
      expect(x.audits.some(([event]) => event === 'sdk_descendants_deferred')).toBe(true)
      rows = [{ pid: 1, ppid: 0, pgid: 1, started: 'init' }]
      await watch.poll()
      expect(fileSdkStore(x.home).load().trip?.owed).toBe(true)
      await x.w.runner.notify('trip', 'resume')
      expect(x.w.runner.stateOf('trip')).toBe('running')
      expect(x.fake.sdk.last().inputs).toHaveLength(1)
      expect(fileSdkStore(x.home).load().trip?.owed).toBe(false)
      await x.w.runner.stop('trip')
    },
  )

  it('posts a warning in the stopped thread when cleanup exhausts its retries', async () => {
    const rows: ProcessRow[] = []
    const posts: Array<[string, string]> = []
    const watch = makeDescendantWatch({ read: async () => rows, kill: () => {}, pollMs: 1_000_000 })
    const x = rig([T('trip')], ['sleep', '300'], {}, BOUNDS, {
      proc: { watch },
      post: async (thread: string, text: string) => {
        posts.push([thread, text])
        return 'sent'
      },
    })
    await x.w.runner.notify('trip')
    const pid = x.fake.leaders.get('trip')!
    await new Promise<void>((resolve) => setImmediate(resolve))
    rows.push({ pid: 2 ** 25, ppid: pid, pgid: 2 ** 25, started: 'recorded' })
    await watch.refresh(pid, processStartTime(pid)!)
    await x.w.runner.stop('trip')
    for (let i = 0; i < 10; i++) await watch.poll()
    expect(posts).toContainEqual([
      'trip',
      'A process started by this session is still running after ten cleanup attempts.',
    ])
    expect(x.w.runner.stateOf('trip')).toBe('off')
  })

  it('ends a group that obeys SIGTERM at once, without SIGKILL', async () => {
    const x = rig([T('trip')], ['sh', '-c', 'sleep 300 & wait'], { interruptNever: true })
    await x.w.runner.notify('trip')
    const leader = x.fake.leaders.get('trip') as number
    const t0 = Date.now()
    await x.w.runner.stop('trip')
    expect(groupGone(leader)).toBe(true)
    expect(Date.now() - t0).toBeLessThan(BOUNDS.interruptMs + BOUNDS.termMs)
  })

  it('gives up on a child that never finishes starting: failed, the group gone', async () => {
    const x = rig([T('trip')], STUBBORN, { initNever: true })
    const t0 = Date.now()
    expect(await x.w.runner.notify('trip')).toBe('failed')
    expect(Date.now() - t0).toBeLessThan(BOUNDS.initMs + BOUNDS.termMs + 2500)
    expect(groupGone(x.fake.leaders.get('trip') as number)).toBe(true)
    expect(x.w.runner.stateOf('trip')).toBe('failed')
    expect(x.w.runner.entryOf('trip')?.pane_pid).toBe(0)
  })

  it('a child that exits by itself before init gives up: its own exit code and a stderr file name, never the stderr', async () => {
    const x = rig([T('trip')], ['sh', '-c', 'echo "mcp server connected; then the real reason" >&2; exit 3'], {
      initNever: true,
    })
    expect(await x.w.runner.notify('trip')).toBe('failed')
    const row = x.audits.find(([e]) => e === 'sdk_start_diag')?.[1]
    expect(row?.thread).toBe('trip')
    expect(row?.exit_code).toBe('3')
    expect(row?.exit_signal).toBeUndefined()
    expect(row?.stderr).toBeUndefined()
    expect(JSON.stringify(row)).not.toContain('real reason')
    expect(readFileSync(join(x.home, 'problems', 'sdk-start', row?.stderr_file as string), 'utf8')).toContain(
      'the real reason',
    )
  })

  it('a later start that fails before it spawns does not report the earlier child', async () => {
    let plans = 0
    const x = rig([T('trip')], ['sh', '-c', 'echo "old child reason" >&2; exit 3'], { initNever: true }, BOUNDS, {
      plan: (r: {
        thread: WorkerThread
        baseEnv: Record<string, string>
        nonce: string
        sessionId: string
        resume: boolean
      }) => {
        if (++plans > 1) throw new Error('no plan this time')
        return {
          launch: {
            session: `t-${r.thread.id}`,
            argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
            cwd: r.thread.cwd,
            env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
          },
          settingsJSON: '{}',
          cwd: r.thread.cwd,
        }
      },
    })
    expect(await x.w.runner.notify('trip')).toBe('failed')
    expect(await x.w.runner.notify('trip')).toBe('failed')
    const rows = x.audits.filter(([e]) => e === 'sdk_start_diag').map(([, f]) => f)
    expect(rows.length).toBe(2)
    expect(rows[0]?.exit_code).toBe('3')
    expect(rows[1]?.error).toBe('no plan this time')
    expect(rows[1]?.exit_code).toBeUndefined()
    expect(rows[1]?.stderr_file).toBeUndefined()
  })

  it('does not hold sdk.tick for the other threads while one child is wedged', async () => {
    const x = rig([T('stuck'), T('free')], STUBBORN, { interruptNever: true })
    x.wake('stuck')
    await x.w.tick()
    expect(x.fake.sdk.children.length).toBe(1)
    // the stuck thread is told to park (its idle session is wedged), and a message for the other comes in meanwhile
    x.fake.sdk.last().finishTurn()
    await new Promise((r) => setTimeout(r, 20))
    writeControl(x.home, {
      v: 1,
      thread_id: 'stuck',
      message_ids: [],
      at: new Date().toISOString(),
      reason: 'control',
      action: 'park',
    })
    const first = x.w.tick()
    await new Promise((r) => setTimeout(r, 20))
    x.wake('free')
    const t0 = Date.now()
    await x.w.tick()
    expect(x.fake.sdk.children.length).toBe(2) // the second thread started while the first one was still being stopped
    expect(Date.now() - t0).toBeLessThan(BOUNDS.interruptMs)
    await first
  })

  it('tells the exit with the child’s pid, and writes no entry that names a pid after the group is gone', async () => {
    const x = rig([T('trip')], ['sh', '-c', 'sleep 300 & wait'], {})
    await x.w.runner.notify('trip')
    await x.w.runner.stop('trip')
    const file = await Bun.file(sdkWorkersPath(x.home)).json()
    expect(file.threads.trip.pane_pid).toBe(0)
    expect(file.threads.trip.pane_start ?? null).toBeNull()
  })
})

describe('a bridge restart finds a child the last bridge left', () => {
  const left = (home: string, pid: number, start: string) => {
    const x = rig([T('trip')], ['sleep', '1'], {})
    void x
    const entry = {
      state: 'live' as const,
      session_id: 'aaaaaaaa-0000-4000-8000-000000000001',
      previous_ids: [],
      tmux: 't-trip',
      pane_pid: pid,
      cwd: realpathSync(tmpdir()),
      model: 'inherit' as const,
      started_at: null,
      last_turn_at: null,
      parked_at: null,
      restarts: [],
      error: null,
      runtime: 'sdk' as const,
    }
    fileSdkStore(home).save('trip', { entry, owed: false, start })
  }
  const stand = () => {
    const c = spawn('sleep', ['300'], { detached: true, stdio: 'ignore' })
    pids.push(c.pid as number)
    return c.pid as number
  }

  it('ends its group before anything is resumed, and the entry names no pid after', async () => {
    const x = rig([T('trip')], ['sleep', '1'], {})
    const pid = stand()
    left(x.home, pid, processStartTime(pid) as string)
    await x.w.runner.restore()
    expect(groupGone(pid)).toBe(true)
    expect(x.w.runner.entryOf('trip')?.pane_pid).toBe(0)
  })

  it('never signals a pid whose start time is not the recorded one (a recycled pid)', async () => {
    const x = rig([T('trip')], ['sleep', '1'], {})
    const pid = stand()
    left(x.home, pid, 'linux:000000000000:1')
    await x.w.runner.restore()
    expect(groupGone(pid)).toBe(false) // another process now: left alone
    expect(x.w.runner.entryOf('trip')?.pane_pid).toBe(0)
  })
})

describe('a child gets time to end on its own after close()', () => {
  it('is not signalled at all when it ends by itself within the grace (a pending transcript write is not cut)', async () => {
    const signals: string[] = []
    const x = rig(
      [T('trip')],
      ['sh', '-c', 'sleep 0.4'],
      {},
      { ...BOUNDS, graceMs: 2_000 },
      {
        proc: { signal: (...a: unknown[]) => (signals.push(String(a[3])), true) },
      },
    )
    await x.w.runner.notify('trip')
    const leader = x.fake.leaders.get('trip') as number
    const t0 = Date.now()
    await x.w.runner.stop('trip')
    expect(signals).toEqual([])
    expect(groupGone(leader)).toBe(true)
    expect(Date.now() - t0).toBeLessThan(1_500) // timing-ok: it must return well before the 2 s grace runs out (the behaviour under test)
  })

  it('is signalled after the grace when it does not end, and the overall bounds still end it', async () => {
    const x = rig([T('trip')], STUBBORN, { interruptNever: true }, { ...BOUNDS, graceMs: 300 })
    await x.w.runner.notify('trip')
    const leader = x.fake.leaders.get('trip') as number
    const t0 = Date.now()
    await x.w.runner.stop('trip')
    const took = Date.now() - t0
    expect(groupGone(leader)).toBe(true)
    expect(took).toBeGreaterThanOrEqual(BOUNDS.interruptMs + 250) // the grace was waited
    expect(took).toBeLessThan(BOUNDS.interruptMs + 300 + BOUNDS.termMs + 2_500)
  })
})

describe('a planned stop of the supervisor', () => {
  it('ends the group of a child that is still in a turn when the drain is over: it never runs on unattended', async () => {
    const x = rig([T('trip')], ['sh', '-c', 'sleep 300 & wait'], {})
    await x.w.runner.notify('trip')
    const leader = x.fake.leaders.get('trip') as number
    expect(groupGone(leader)).toBe(false) // a turn is running (the fake never finishes it)
    await x.w.stop(20) // the drain's bound passes with the turn still running
    for (let i = 0; i < 40 && !groupGone(leader); i++) await new Promise((r) => setTimeout(r, 25))
    expect(groupGone(leader)).toBe(true)
  })
})

describe('a switch to the CLI waits for the old child’s group', () => {
  it('stays the runner’s, leaves no session id and audits the wait while the group is alive; completes once it is gone', async () => {
    let blocked = true
    const threads = [T('trip')]
    const x = rig(
      threads,
      ['sh', '-c', 'sleep 300 & wait'],
      {},
      { ...BOUNDS, killMs: 300 },
      {
        // a group nobody can signal: the end of the session leaves it alive
        proc: { signal: (...a: Parameters<typeof signalOwnGroup>) => (blocked ? false : signalOwnGroup(...a)) },
      },
    )
    await x.w.runner.notify('trip')
    const leader = x.fake.leaders.get('trip') as number
    x.fake.sdk.last().finishTurn()
    await new Promise((r) => setTimeout(r, 20))
    threads[0] = { ...(threads[0] as WorkerThread), runtime: 'cli' }
    await x.w.runner.switchOut('trip')
    expect(groupGone(leader)).toBe(false)
    expect(x.w.runner.owns('trip')).toBe(true) // no pane may start beside a live child
    expect(takeHandoff(x.home, 'trip')).toBeNull()
    expect(x.audits.some(([e, f]) => e === 'sdk_switch_waits' && f?.why === 'group alive')).toBe(true)
    blocked = false
    await x.w.runner.switchOut('trip')
    expect(groupGone(leader)).toBe(true)
    expect(x.w.runner.owns('trip')).toBe(false)
    expect(takeHandoff(x.home, 'trip')?.sessionId).not.toBeNull()
  })
})

describe('the SDK tick never holds the supervisor’s shared loop, nor one thread another', () => {
  it('a slow cold start costs the loop nothing, and a healthy thread beside it is served meanwhile', async () => {
    const x = rig([T('slow'), T('free')], STUBBORN, { initNever: true })
    let passes = 0
    const errors: unknown[] = []
    const tick = detachedTick(
      () => {
        passes++
        return x.w.tick()
      },
      (e) => errors.push(e),
    )
    x.wake('slow')
    const t0 = Date.now()
    tick() // starts the slow session; its initialization never answers
    tick() // a second pass goes on at once; the slow thread is skipped (its own guard), no second child for it
    expect(Date.now() - t0).toBeLessThan(BOUNDS.initMs / 2) // the loop did not wait for the start (it would, up to initMs)
    await new Promise((r) => setTimeout(r, 30))
    expect(x.fake.sdk.children.length).toBe(1)
    x.wake('free')
    tick() // while the slow one is still starting: the other thread starts
    await new Promise((r) => setTimeout(r, 30))
    expect(x.fake.sdk.children.length).toBe(2) // one hung init blocks nobody else
    expect(passes).toBe(3)
    await new Promise((r) => setTimeout(r, BOUNDS.initMs + BOUNDS.termMs + 500))
    expect(x.w.runner.stateOf('slow')).toBe('failed') // the start gave up on its own bound
    expect(errors).toEqual([])
  })

  it('an error in a pass is handed to onError and never stops the next pass', async () => {
    const errors: string[] = []
    let n = 0
    const tick = detachedTick(
      async () => {
        n++
        if (n === 1) throw new Error('boom')
      },
      (e) => errors.push((e as Error).message),
    )
    tick()
    await new Promise((r) => setTimeout(r, 10))
    tick()
    await new Promise((r) => setTimeout(r, 10))
    expect(n).toBe(2)
    expect(errors).toEqual(['boom'])
  })
})

it('stops escalating when the leader identity changes during the termination wait', async () => {
  const sent: NodeJS.Signals[] = []
  let start = 'first'
  // Use an existing pid for the liveness probe. All signals and identity reads are fake.
  const pid = process.pid
  const status = await stopGroup(
    pid,
    start,
    { termMs: 100, killMs: 100 },
    {
      identity: { processStartTime: () => start, processGroup: () => pid },
      watch: makeDescendantWatch({ read: async () => [] }),
      signal: (_id, target, stamp, signal) => {
        expect(target).toBe(pid)
        expect(stamp).toBe('first')
        sent.push(signal)
        return true
      },
      sleep: async () => {
        start = 'second'
      },
    },
  )
  expect(status).toBe('gone')
  expect(sent).toEqual(['SIGTERM'])
})
