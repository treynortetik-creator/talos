// gate-reads: apps/bridge/test/*.ts apps/bridge/test-contract/*.ts apps/relay/test/*.ts apps/web/test/*.ts packages/*.ts e2e/*.ts scripts/*.ts
// Every test that starts the real bridge (src/server.ts) gets an isolated env, never the owner's real home, inbox, Claude folder or
// Chronos. One place makes that env (testkit bridgeChildEnv): FakeClaude calls it for every command that is the bridge, and a test
// that spawns the bridge by hand must call it too. This file checks the helper, and that no spawn in the repo bypasses it.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { bridgeChildEnv, t } from '@talos-app/testkit'
import { scanSource } from './spawn-scan.ts'

const REPO = resolve(import.meta.dir, '..', '..', '..')
const BRIDGE = ['bun', 'run', join(REPO, 'apps', 'bridge', 'src', 'server.ts')]

const made: Array<() => void> = []
afterEach(() => {
  for (const f of made.splice(0)) f()
})

describe('bridgeChildEnv', () => {
  test('a caller that asks for the real home as HOME is refused', () => {
    expect(() => bridgeChildEnv(BRIDGE, { HOME: userInfo().homedir })).toThrow(/real home/)
  })
})

// ---- no spawn bypasses it -------------------------------------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'test-results', 'playwright-report'])
function* tsFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) yield* tsFiles(p)
    else if (/\.(ts|mts|tsx)$/.test(name)) yield p
  }
}

/** The places a test or a harness starts processes. */
const ROOTS = [
  'apps/bridge/test',
  'apps/bridge/test-contract',
  'apps/relay/test',
  'apps/web/test',
  'packages',
  'e2e',
  'scripts',
]

describe('no test spawns the real bridge or its CLI without bridgeChildEnv', () => {
  test(
    'every spawn of src/server.ts or src/cli.ts in the repo takes its own env from bridgeChildEnv',
    () => {
      const bad: string[] = []
      let seen = 0
      for (const root of ROOTS) {
        const dir = join(REPO, root)
        if (!existsSync(dir)) continue
        for (const file of tsFiles(dir)) {
          if (file.endsWith('test-bridge-spawn.test.ts') || file.endsWith('spawn-scan.ts')) continue
          // product code in a package's src is not a test: only the testkit's own src is a harness
          if (/^packages\/(?!testkit\/)[^/]+\/src\//.test(relative(REPO, file))) continue
          const r = scanSource(readFileSync(file, 'utf8'), relative(REPO, file))
          seen += r.seen
          bad.push(...r.bad)
        }
      }
      expect(seen).toBeGreaterThan(5) // the scan finds the spawns it is meant to police
      expect(bad, `these start the bridge or its CLI without an env from bridgeChildEnv:\n${bad.join('\n')}`).toEqual(
        [],
      )
      // it reads every test in the repo: the runner's 5 s default is too little when other work shares the machine
    },
    t(60_000),
  )
})
