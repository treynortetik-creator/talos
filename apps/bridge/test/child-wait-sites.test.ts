// Every site that waits on a child (discovery, the Chronos adapter, a heartbeat source, runCommandAsync, `shortcuts sign`)
// against a child that exits while a grandchild keeps its output pipe open, so 'close' comes 30 s late: each settles in
// bounded time, reports what the child really did, and never signals the pid of a child that has exited (nor its group, but
// for a heartbeat source's group while it still has members of the source's session: heartbeat/leftovers.ts).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import type { BridgeEnv } from '../src/config.ts'
import { runSource } from '../src/heartbeat/spawn.ts'
import { ChronosAdapter } from '../src/schedules/chronos-adapter.ts'
import { discover } from '../src/schedules/discovery.ts'
import { heldPipeBin, heldPipeScript, killHeldPipes } from './held-pipe.ts'

let dir = ''
const pidFiles: string[] = []
const pidFile = () => {
  const f = join(dir, `gc-${pidFiles.length}`)
  pidFiles.push(f)
  return f
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-wait-child-'))
})
afterEach(() => {
  killHeldPipes(pidFiles.splice(0))
  rmSync(dir, { recursive: true, force: true })
})

/** Every signal sent while `f` runs: process.kill(pid) and ChildProcess#kill. */
async function signalsDuring<T>(f: () => Promise<T>): Promise<{ r: T; signals: unknown[][] }> {
  const signals: unknown[][] = []
  const pk = spyOn(process, 'kill').mockImplementation(((pid: number, sig?: string | number) => {
    signals.push(['process.kill', pid, sig])
    return true
  }) as typeof process.kill)
  const ck = spyOn(ChildProcess.prototype, 'kill').mockImplementation(function (this: ChildProcess, sig?: unknown) {
    signals.push(['child.kill', this.pid, sig])
    return true
  })
  try {
    return { r: await f(), signals }
  } finally {
    pk.mockRestore()
    ck.mockRestore()
  }
}

/** The signals sent while `f` runs, passed through for real: [`process.kill` args], [`ChildProcess#kill` args]. */
async function realSignalsDuring<T>(f: () => Promise<T>): Promise<{ r: T; pk: unknown[][]; ck: unknown[][] }> {
  const pk = spyOn(process, 'kill')
  const ck = spyOn(ChildProcess.prototype, 'kill')
  try {
    const r = await f()
    return { r, pk: [...pk.mock.calls], ck: [...ck.mock.calls] }
  } finally {
    pk.mockRestore()
    ck.mockRestore()
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const pidsIn = (f: string) =>
  readFileSync(f, 'utf8')
    .split('\n')
    .map(Number)
    .filter((n) => n > 0)

/** Every process.kill call was a group signal (TERM or KILL to a negative pid), or a probe of our own (signal 0). */
const groupSignalsOnly = (pk: unknown[][]) =>
  pk.every(([pid, sig]) => sig === 0 || ((pid as number) < 0 && (sig === 'SIGTERM' || sig === 'SIGKILL')))
const waitUntil = async (f: () => boolean, ms = t(3000)) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (f()) return
  expect(f()).toBe(true)
}

const elapsed = async <T>(f: () => Promise<T>) => {
  const t0 = Date.now()
  const r = await f()
  return { r, ms: Date.now() - t0 }
}

/** A deadline handed to a call that is not meant to reach it: far past a process start on a loaded machine, short of the held sleep. */
const FAR_DEADLINE_MS = 20_000

describe('discovery', () => {
  const env = (bin: string) =>
    ({
      scheduler: 'auto',
      chronosBin: bin,
      chronosAutoDiscover: false,
      chronosConfig: undefined,
      schedulerTimeoutMs: 5000,
      chronosNow: undefined,
      pathDirs: ['/usr/bin', '/bin'],
      userHome: dir,
    }) as unknown as BridgeEnv
  /**
   * The Mac's name comes from a stub that answers at once: the real scutil is a call of its own with a deadline of its own, so on
   * a loaded Mac it could be killed too and be counted as the stuck call (and a test must not read the host's name).
   */
  const scutilStub = () => {
    const bin = join(dir, 'scutil')
    writeFileSync(bin, '#!/bin/sh\necho "Test Mac"\n', { mode: 0o755 })
    return bin
  }
  const deps = (timeoutMs: number) =>
    ({
      meta: { threadOf: () => undefined, offerAgeS: () => null },
      now: () => Date.now(),
      clockIso: () => new Date().toISOString(),
      timeoutMs,
      scutilBin: scutilStub(),
    }) as unknown as Parameters<typeof discover>[1]

  test(
    'an old Chronos whose `version` exits while a grandchild holds stdout is read as old, at once, with no signal',
    async () => {
      const pf = pidFile()
      const bin = heldPipeBin(
        dir,
        'chronos',
        pf,
        'if [ "$1" = api ]; then echo usage >&2; exit 2; fi; echo "chronos 0.2.2"',
      )
      const { r, signals } = await signalsDuring(() => elapsed(() => discover(env(bin), deps(FAR_DEADLINE_MS))))
      // The call's own deadline is far past any start-up delay on a loaded machine, so what is checked is the state: the exit was
      // read without waiting for 'close' (waiting would run into the deadline: unanswered, and a kill), and the held sleep is
      // still there when discover returns.
      expect(r.r.state).toBe('unsupported')
      expect(signals).toEqual([])
      expect(alive(pidsIn(pf)[0] as number)).toBe(true)
    },
    t(60_000),
  )
})

describe('the Chronos adapter', () => {
  const adapter = (bin: string, timeoutMs: number) =>
    new ChronosAdapter({ bin, timeoutMs, env: { path: '/usr/bin:/bin' } })

  test(
    'a real answer from a call whose pipe a grandchild holds is the answer, not adapter_timeout, and nothing is signalled',
    async () => {
      const bin = heldPipeBin(dir, 'chronos', pidFile(), `echo '{"ok":true}'`)
      const { r, signals } = await signalsDuring(() => elapsed(() => adapter(bin, 3000).raw(['version'])))
      expect(r.r).toEqual({ ok: true })
      expect(r.ms).toBeLessThan(t(2500))
      expect(signals).toEqual([])
    },
    t(20_000),
  )

  test(
    'a call still running at its timeout is a timeout, and its group is killed while it runs',
    async () => {
      const pf = pidFile()
      const bin = join(dir, 'chronos')
      writeFileSync(bin, `#!/bin/sh\n/bin/sleep 30 & echo $! > '${pf}'; wait\n`, { mode: 0o755 })
      // 2 s: long enough on a loaded Mac for the shell to record its sleep before the timeout
      const { r, ms } = await elapsed(() =>
        adapter(bin, 2000)
          .raw(['version'])
          .then(
            () => 'answered',
            (e: { kind?: string }) => e.kind,
          ),
      )
      expect(r).toBe('timeout')
      expect(ms).toBeLessThan(t(5000))
      await waitUntil(() => pidsIn(pf).filter(alive).length === 0, t(8000))
      expect(pidsIn(pf).filter(alive)).toEqual([]) // the group went, grandchild too
    },
    t(20_000),
  )
})

describe('a heartbeat source', () => {
  test(
    'a source that succeeds while a grandchild holds stdout is a success, and the grandchild goes with its group',
    async () => {
      const pf = pidFile()
      const lines: string[] = []
      const { r, pk, ck } = await realSignalsDuring(async () => {
        const res = await elapsed(() =>
          runSource({
            argv: ['/bin/sh', '-c', heldPipeScript(pf)],
            env: { PATH: '/usr/bin:/bin' },
            stdin: '',
            timeoutMs: 2000,
            log: (l) => lines.push(l),
          }),
        )
        // the cleanup's own completion: it logs exactly one line when done (the time is only a hang cap)
        await waitUntil(() => lines.length > 0, t(20_000))
        return res
      })
      expect(r.r).toEqual({ ok: true, stdout: 'done\n', stderr: '', code: 0 })
      expect(r.ms).toBeLessThan(t(2000))
      expect(lines).toEqual(['leftovers ended'])
      expect(ck).toEqual([])
      expect(groupSignalsOnly(pk)).toBe(true) // never the reaped leader's own pid
      await waitUntil(() => pidsIn(pf).every((p) => !alive(p)), t(3000)) // TERMed (then KILLed) by the time it logged
    },
    t(30_000),
  )

  test(
    'a source still running at its limit is a timeout, and its group is killed',
    async () => {
      const pf = pidFile()
      const r = await runSource({
        argv: ['/bin/sh', '-c', `/bin/sleep 30 & echo $! > '${pf}'; wait`],
        env: { PATH: '/usr/bin:/bin' },
        stdin: '',
        timeoutMs: 2000, // long enough on a loaded Mac for the shell to record its sleep first
      })
      expect(r).toMatchObject({ ok: false, reason: 'timeout' })
      await waitUntil(() => pidsIn(pf).filter(alive).length === 0, t(8000))
      expect(pidsIn(pf).filter(alive)).toEqual([])
    },
    t(20_000),
  )
})
