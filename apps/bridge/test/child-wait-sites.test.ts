import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSignalablePid, ownProgram, readPid, t } from '@talos-app/testkit'
import { runSource } from '../src/heartbeat/spawn.ts'
import { ChronosAdapter } from '../src/schedules/chronos-adapter.ts'
import { waitFor } from './helpers.ts'

let dir = ''
let pidFile: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-wait-child-'))
  pidFile = join(dir, 'pid')
})
afterEach(() => {
  try {
    const pid = readPid(pidFile)
    if (isSignalablePid(pid)) process.kill(pid, 'SIGKILL')
  } catch {
    /* already gone or never started */
  }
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

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
describe('the Chronos adapter', () => {
  const adapter = (bin: string, timeoutMs: number) =>
    new ChronosAdapter({ bin, timeoutMs, testRoot: dir, env: { home: dir, path: '/usr/bin:/bin' } })

  test(
    'a real answer from a call whose pipe a grandchild holds is the answer, not adapter_timeout, and nothing is signalled',
    async () => {
      const bin = ownProgram(
        join(dir, 'chronos'),
        `#!/bin/sh
/bin/sleep 30 & echo $! > '${pidFile}'
echo '{"ok":true}'
`,
      )
      const { r, signals } = await signalsDuring(() => adapter(bin, 3000).raw(['version']))
      expect(r).toEqual({ ok: true })
      expect(signals).toEqual([])
    },
    t(20_000),
  )
})

test(
  'a source still running at its limit is a timeout, and its group is killed',
  async () => {
    const pf = pidFile
    const r = await runSource({
      argv: ['/bin/sh', '-c', `/bin/sleep 30 & echo $! > '${pf}'; wait`],
      env: { PATH: '/usr/bin:/bin' },
      stdin: '',
      timeoutMs: 800, // long enough on a loaded Mac for the shell to record its sleep first
    })
    expect(r).toMatchObject({ ok: false, reason: 'timeout' })
    const pid = readPid(pf)
    expect(isSignalablePid(pid)).toBe(true)
    await waitFor(() => !alive(pid), t(8000))
  },
  t(30_000),
)
