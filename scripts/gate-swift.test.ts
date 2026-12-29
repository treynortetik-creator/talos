// A Swift test filter can match nothing and still exit successfully. The gate must refuse it.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { fakeTool } from './fake-tool'
import { gateTestEnv } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const env = gateTestEnv({
  TALOS_CI_CACHE: mkdtempSync(join(tmpdir(), 'gate-swift-cache-')),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
})
dirs.push(env.TALOS_CI_CACHE as string)

const DESKTOP = 'apps/desktop'
const GUARD = 'apps/mobile/ios/BridgeGuard'

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'gate-swift-'))
  dirs.push(T)
  const git = (...a: string[]) => {
    const r = spawnSync('git', a, { cwd: T, env, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const put = (f: string, t = 'x\n') => {
    mkdirSync(dirname(join(T, f)), { recursive: true })
    writeFileSync(join(T, f), t)
  }
  git('init', '-q', '-b', 'main')
  mkdirSync(join(T, 'scripts'))
  for (const f of [
    'gate.sh',
    'gate-fast.sh',
    'talos-machine.sh',
    'gate-inputs.txt',
    'gate-fast-keepout.txt',
    'check-no-personal.sh',
    'check-token-shapes.sh',
    'ci-desktop-gate.sh',
    'denylist.generic.txt',
  ])
    cpSync(join(here, f), join(T, 'scripts', f))
  cpSync(join(here, 'gate'), join(T, 'scripts/gate'), { recursive: true })
  put('docs/protected-paths.txt', 'apps/bridge/src/keys.ts\n')
  put('docs/a.md')
  put('apps/web/src/a.ts')
  put('apps/bridge/src/a.ts')
  put(`${DESKTOP}/Package.swift`, '// swift-tools-version:5.9\n')
  put(`${DESKTOP}/Sources/TalosSupervisor/Supervisor.swift`, 'let t = 1\n')
  put(`${DESKTOP}/Tests/TalosSupervisorTests/SupervisorTests.swift`, 'let t = 1\n')
  put(`${GUARD}/Package.swift`, '// swift-tools-version:5.9\n')
  put(`${GUARD}/Sources/BridgeGuard/A.swift`, 'let a = 1\n')
  put(`${GUARD}/Tests/BridgeGuardTests/A.swift`, 'let a = 1\n')
  put('apps/mobile/ios/TalosPushCore/Package.swift', '// swift-tools-version:5.9\n')
  put('apps/mobile/ios/App/CapApp-SPM/Package.swift', '// swift-tools-version:5.9\n')
  put('apps/mobile/ios/App/App/AppDelegate.swift', 'let a = 1\n')
  put('.gitignore', 'node_modules\nbin\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  put(`${GUARD}/Tests/BridgeGuardTests/A.swift`, 'let a = 2\n')
  git('add', '-A')
  git('commit', '-qm', 'change')
  const bin = join(T, 'bin')
  mkdirSync(bin)
  fakeTool(bin, 'pnpm', '#!/bin/sh\nexit 0\n')
  fakeTool(bin, 'uname', '#!/bin/sh\n[ "$1" = -s ] && { echo Darwin; exit 0; }\nexec /usr/bin/uname "$@"\n')
  fakeTool(
    bin,
    'swift',
    '#!/bin/sh\nif [ "$1" = test ]; then echo "Test run with 0 tests in 0 suites passed after 0.001 seconds."; fi\nexit 0\n',
  )
  fakeTool(bin, 'swiftc', '#!/bin/sh\nexit 0\n')
  put('node_modules/.bin/biome', '#!/bin/sh\nexit 0\n')
  chmodSync(join(T, 'node_modules/.bin/biome'), 0o755)
  return { T, bin, base }
}

it('refuses a successful Swift run with no tests', () => {
  const { T, bin, base } = repo()
  const r = spawnSync('bash', ['scripts/gate.sh', '--base', base, '--fast'], {
    cwd: T,
    env: { ...env, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  })
  expect(r.status, r.stderr).toBe(1)
  expect(r.stderr).toContain(`the swift tests of ${GUARD} ran no test`)
})
