// close() must end everything a call started, even a child that is mid-fork when the group is signalled. A single group SIGKILL
// misses such a child on macOS: it ends up with the group's id, its parent gone, and nothing left to kill it.
import { expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { killPid } from '../../../../packages/testkit/src/pid-guard.ts'
import { scanRun } from '../../../../packages/testkit/src/run-tmp.ts'
import { t } from '../../../../packages/testkit/src/time-factor.ts'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'

const ROUNDS = Number(process.env.CLOSE_RACE_ROUNDS ?? 40)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The run's own processes that name `dir`. An unreadable process list fails the test: it is not "none left". */
function survivors(dir: string) {
  const scan = scanRun(dir)
  if (!scan) throw new Error('the process list could not be read, so survivors could not be counted')
  return scan.owned
}

function endSurvivors(dir: string) {
  for (const p of survivors(dir)) {
    try {
      killPid(p.pid, 'SIGKILL')
    } catch {
      // gone
    }
  }
}

test(
  'close() leaves no process of a call behind, whenever in its forking it lands',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-close-race-'))
    // a program that forks helpers (each a shell, then a sleep) as fast as it can; each names `dir`. Capped at 400 forks, and
    // each helper ends in 20 s, so the storm ends by itself if the runner dies before close().
    const bin = join(dir, 'chronos')
    writeFileSync(
      bin,
      `#!/bin/sh\nn=0\nwhile [ $n -lt 400 ]; do /bin/sh -c 'sleep 20; : "$0"' '${dir}' & n=$((n+1)); done\nwait\n`,
    )
    chmodSync(bin, 0o755)
    const adapter = new ChronosAdapter({ bin, timeoutMs: 60_000 })
    let left = 0
    try {
      for (let i = 0; i < ROUNDS; i++) {
        const call = adapter.raw(['x'], undefined, 60_000, true).catch(() => {})
        await sleep(5 + (i % 25) * 4)
        adapter.close()
        await call
        await adapter.sweepsDone() // the bounded look after the kill, which is what shutdown waits for
        const end = Date.now() + t(3000)
        let owned = survivors(dir)
        while (owned.length > 0 && Date.now() < end) {
          await sleep(t(100))
          owned = survivors(dir)
        }
        left += owned.length
        endSurvivors(dir)
      }
    } finally {
      endSurvivors(dir)
    }
    expect(left).toBe(0)
  },
  t(600_000),
)
