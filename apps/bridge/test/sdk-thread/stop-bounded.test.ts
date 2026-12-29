// Stopping an SDK session is bounded (F1): interrupt() has a limit, then close(), then SIGTERM and SIGKILL to the child's own process
// GROUP, and the stop waits until the group is gone (close() is never taken for the child's exit). A child that never answers an
// interrupt, ignores SIGTERM or never finishes starting costs only that thread: sdk.tick goes on for the others. The stand-in is `sh`
// with a `sleep` under it, spawned through the SDK's own spawn option; no model, no sign-in.
import { afterEach, describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeSdkQuery } from '@talos-app/testkit'
import { processStartTime } from '../../src/proc-identity.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { testTempDir } from '../temp-dirs.ts'

const pids: number[] = []
afterEach(() => {
  for (const p of pids.splice(0))
    try {
      process.kill(-p, 'SIGKILL')
    } catch {
      // gone
    }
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
  const home = realpathSync(testTempDir('talos-sdkstop-'))
  const fake = wedged(cmd, o)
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
    audit: () => {},
    clock: real,
    queryFn: fake.queryFn,
    options: { realFile: (p) => p },
    bounds,
    ...extra,
  })
  return { home, fake, w }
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
    await x.w.runner.stop('trip')
    // close() has long since ended the stream: the stop did not return on that, but when the group was gone
    expect(x.fake.sdk.last().closed).toBe(true)
    expect(groupGone(leader)).toBe(true)
    expect(x.w.runner.stateOf('trip')).toBe('off')
    expect(x.w.runner.entryOf('trip')?.pane_pid).toBe(0)
  })
})

describe('a bridge restart finds a child the last bridge left', () => {
  const left = (home: string, pid: number, start: string) => {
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
