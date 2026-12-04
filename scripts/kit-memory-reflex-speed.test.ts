// The memory reflex test's speed bound scales with the machine, like every test budget (kit/scripts/test-memory-reflex.sh). The kit is
// shipped and cannot source scripts/talos-machine.sh, so the script holds a small copy of the load rule; this runs the real script with
// a made-up measurement (TALOS_REFLEX_SAMPLES_MS, the median it "measured") and a made-up load (GATE_LOAD, as talos-machine.sh reads it).
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeAll, describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { ROOT } from './size-report.ts'

// 199 ms is what the check read at load 14 on 4 cores, against its 150 ms limit.
const SAMPLES = '199,199,199,199,199'

async function speedLine(env: Record<string, string>): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'rfx-'))
  try {
    const r = await promisify(execFile)('bash', [join(ROOT, 'kit/scripts/test-memory-reflex.sh')], {
      cwd: join(ROOT, 'kit'),
      env: { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: home, TALOS_REFLEX_SAMPLES_MS: SAMPLES, ...env },
      timeout: scaled(120_000),
    }).catch((e) => e as { stdout?: string; stderr?: string }) // a failing check exits 1: its output is still the answer
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
    return out.split('\n').find((l) => /speed: median under/.test(l)) ?? `no speed line: ${out.slice(-300)}`
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

describe('test-memory-reflex.sh speed bound', () => {
  // three runs of a script that takes about 9 s alone: side by side
  const loaded = { GATE_LOAD: '1000 1000' }
  // three quarters of a process per core: past the half where the rule doubles the budget, under one per core
  const cores = Number(
    execFileSync('bash', ['-c', '. scripts/talos-machine.sh; all_cores'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    }),
  )
  const threeQuarters = String(cores * 0.75)
  let runs: string[] = []
  beforeAll(async () => {
    runs = await Promise.all([
      speedLine({ ...loaded, TALOS_TEST_TIME_FACTOR: '1' }),
      speedLine({ ...loaded, TALOS_TEST_TIME_FACTOR: '3' }),
      speedLine(loaded),
      speedLine({ GATE_LOAD: '0 0' }),
      speedLine({ GATE_LOAD: threeQuarters }),
    ])
  }, scaled(150_000))
  it('fails 199 ms against the 150 ms limit when the factor is set to 1, whatever the load says', () => {
    expect(runs[0]).toMatch(/FAIL\s+speed: median under 150 ms/)
  })
  it('passes 199 ms when the set factor is 3: 450 ms', () => {
    expect(runs[1]).toMatch(/ok\s+speed: median under 450 ms/)
  })
  it('with no factor set, takes the load rule: any machine at load 1000 is at the cap, 4, so 600 ms', () => {
    expect(runs[2]).toMatch(/ok\s+speed: median under 600 ms/)
  })
  it("takes the same factor as scripts/talos-machine.sh's talos_time_factor, at no load, past half a process per core and at the cap", () => {
    const bash = (load: string) =>
      Number(
        execFileSync(
          'bash',
          ['-c', '. scripts/talos-machine.sh; talos_time_factor "$(all_cores)"; echo "$TALOS_TEST_TIME_FACTOR"'],
          { cwd: ROOT, env: { PATH: process.env.PATH ?? '', GATE_LOAD: load }, encoding: 'utf8' },
        ),
      )
    const limit = (line: string) => Number(line.match(/median under (\d+) ms/)?.[1])
    expect(limit(runs[3])).toBe(150 * bash('0 0'))
    expect(limit(runs[2])).toBe(150 * bash('1000 1000'))
    expect(limit(runs[4])).toBe(150 * bash(threeQuarters))
  })
})
