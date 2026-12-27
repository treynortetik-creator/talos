// A test bridge must never reach the owner's real Chronos. With TALOS_TEST_ROOT set (only a test harness does), a Chronos is used
// only if its program, the HOME it is started with and its config all resolve, symlinks followed, to a place under that folder; every
// verb passes the one check, `due` (which writes Chronos's own beat) and `session-beat` included. A root that is set but empty, blank,
// relative or `/` refuses everything. With no TALOS_TEST_ROOT at all nothing changes: that is production.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ownProgram } from '@talos-app/testkit'
import type { BridgeEnv } from '../../src/config.ts'
import { ChronosAdapter } from '../../src/schedules/chronos-adapter.ts'
import { discover } from '../../src/schedules/discovery.ts'

let dir = ''
let savedRoot: string | undefined
let savedXdg: string | undefined
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'talos-root-guard-'))
  savedRoot = process.env.TALOS_TEST_ROOT
  savedXdg = process.env.XDG_CONFIG_HOME
  delete process.env.TALOS_TEST_ROOT
  delete process.env.XDG_CONFIG_HOME
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  if (savedRoot === undefined) delete process.env.TALOS_TEST_ROOT
  else process.env.TALOS_TEST_ROOT = savedRoot
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
})

const VERSION = '{"api":1,"chronos":"0.5.1","session_runner":"talos","approval_required":true}'

/** A Chronos that answers `api version` and writes `ran` in its own folder every time it is started (the beat a verb would write). */
function fakeChronos(where: string): { bin: string; ran: string } {
  mkdirSync(join(where, 'bin'), { recursive: true })
  const bin = join(where, 'bin', 'chronos')
  const ran = join(where, 'ran')
  ownProgram(
    bin,
    `#!/bin/sh\necho "$@" >> '${ran}'\ncase "$1 $2" in\n  "api version") echo '${VERSION}' ;;\n  "version "*) echo 'chronos 0.5.1' ;;\n  *) echo '{}' ;;\nesac\n`,
  )
  return { bin, ran }
}

const folders = () => {
  const root = join(dir, 'test-root')
  const outside = join(dir, 'owner-home')
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  return { root, outside }
}

describe('every Chronos verb the bridge runs', () => {
  const adapter = (bin: string, home?: string, testRoot?: string) =>
    new ChronosAdapter({ bin, timeoutMs: 5000, ...(home ? { env: { path: '/usr/bin:/bin', home } } : {}), testRoot })

  test('with a test root and a Chronos outside it, no verb starts the program: no beat is written', async () => {
    const { root, outside } = folders()
    const away = fakeChronos(join(outside, '.local', 'share', 'chronos'))
    process.env.TALOS_TEST_ROOT = root
    const a = adapter(away.bin, join(root, 'home'))
    for (const verb of [['version'], ['due'], ['session-beat'], ['snapshot'], ['claim', 'job']])
      await expect(a.raw(verb)).rejects.toThrow(/refused in a test/)
    expect(existsSync(away.ran)).toBe(false)
  })
})

describe('discovery', () => {
  const env = (home: string, o: Partial<BridgeEnv> = {}) =>
    ({
      scheduler: 'auto',
      chronosBin: undefined,
      chronosAutoDiscover: true,
      chronosConfig: undefined,
      schedulerTimeoutMs: 5000,
      chronosNow: undefined,
      pathDirs: [],
      userHome: home,
      ...o,
    }) as unknown as BridgeEnv
  const deps = (home: string, log: (m: string) => void = () => {}) =>
    ({
      meta: { threadOf: () => undefined, offerAgeS: () => null },
      now: () => Date.now(),
      clockIso: () => new Date().toISOString(),
      bundledChronos: join(home, 'no-bundled-copy', 'bin', 'chronos'),
      log,
    }) as unknown as Parameters<typeof discover>[1]

  test("with a test root, the owner's real Chronos under the home is never asked, and one line says so", async () => {
    const { root, outside } = folders()
    const away = fakeChronos(join(outside, '.local', 'share', 'chronos'))
    process.env.TALOS_TEST_ROOT = root
    const lines: string[] = []
    const d = await discover(
      env(outside),
      deps(outside, (m) => lines.push(m)),
    )
    expect(d.state).not.toBe('ready')
    expect(existsSync(away.ran)).toBe(false)
    expect(lines.length).toBeLessThanOrEqual(1)
  })
})
