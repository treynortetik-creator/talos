import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isSignalablePid, ownProgram, readPid, t } from '@talos-app/testkit'
import { ChronosAdapter } from '../src/schedules/chronos-adapter.ts'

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
