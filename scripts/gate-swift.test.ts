// scripts/gate.sh's "swift build (<package>)" step: nothing else in the gate compiles Swift, so a change to a *.swift file
// (or a package manifest) must build its SwiftPM package, tests included, in the fast gate and the full one; a machine that
// cannot build Swift refuses the push, it never skips. `--plan` runs nothing; the run tests use stand-in pnpm, biome, swift
// and uname, as gate.test.ts does for pnpm and biome.
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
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
const step = (pkg: string) => [`swift build (${pkg})`, '\tswift build --build-tests']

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
  const commit = (files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(f, t)
    git('add', '-A')
    git('commit', '-qm', 'change')
  }
  const plan = (...a: string[]) => {
    const r = spawnSync('bash', ['scripts/gate.sh', '--plan', '--base', base, ...a], { cwd: T, env, encoding: 'utf8' })
    expect(r.stderr).not.toContain('plan-check:')
    expect(r.status, r.stderr).toBe(0)
    return r.stdout.trim().split('\n')
  }
  /** A real (not --plan) run with stand-in tools; `swiftBody` is the stand-in swift, null for none on PATH's front. */
  const run = (opts: {
    uname: string
    swift?: string
    swiftc?: string
    pnpm?: string
    noSwift?: boolean
    args?: string[]
    extra?: Record<string, string>
  }) => {
    put('node_modules/.bin/biome', '#!/bin/sh\necho "biome $*" >> "$CALLS"\nexit 0\n')
    const bin = join(T, 'bin')
    mkdirSync(bin, { recursive: true })
    fakeTool(bin, 'pnpm', opts.pnpm ?? '#!/bin/sh\necho "pnpm $*" >> "$CALLS"\nexit 0\n')
    fakeTool(bin, 'uname', `#!/bin/sh\n[ "$1" = -s ] && { echo ${opts.uname}; exit 0; }\nexec /usr/bin/uname "$@"\n`)
    if (opts.swift) fakeTool(bin, 'swift', opts.swift)
    if (opts.swift || opts.swiftc) fakeTool(bin, 'swiftc', opts.swiftc ?? '#!/bin/sh\nexit 0\n')
    // no swift at all: a PATH folder that holds one (/usr/bin on a Mac) is replaced by links to everything in it but swift
    const path = (process.env.PATH ?? '')
      .split(':')
      .map((d, i) => {
        if (!opts.noSwift || !d || !existsSync(join(d, 'swift'))) return d
        const mirror = join(bin, `path-${i}`) // inside bin: ignored, so the gate sees no new files
        mkdirSync(mirror)
        for (const name of readdirSync(d)) if (!name.startsWith('swift')) symlinkSync(join(d, name), join(mirror, name))
        return mirror
      })
      .join(':')
    const calls = join(T, 'calls.log')
    rmSync(calls, { force: true })
    spawnSync('chmod', ['+x', join(T, 'node_modules/.bin/biome')])
    const p = spawnSync('bash', ['scripts/gate.sh', '--base', base, ...(opts.args ?? ['--fast'])], {
      cwd: T,
      env: { ...env, CALLS: calls, PATH: `${bin}:${path}`, ...opts.extra },
      encoding: 'utf8',
    })
    return { ...p, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] }
  }
  return { T, git, put, commit, plan, run, base }
}

describe('--plan lists "swift build (<package>)" for a Swift change, in the fast gate and the full one', () => {
  it('a Swift source file in the Mac app plans it, in both', () => {
    const r = repo()
    r.commit({ [`${DESKTOP}/Sources/TalosSupervisor/Supervisor.swift`]: 'let t = 2\n' })
    expect(r.plan()).toEqual(expect.arrayContaining(step(DESKTOP)))
    expect(r.plan('--fast')).toEqual(expect.arrayContaining(step(DESKTOP)))
  })
})

describe('a planned Swift step on a machine that cannot build Swift refuses', () => {
  it('not a Mac: one plain line says to land it from a Mac, before any step runs', () => {
    const r = repo()
    r.commit({ [`${GUARD}/Tests/BridgeGuardTests/A.swift`]: 'let a = 2\n' })
    const p = r.run({ uname: 'Linux', swift: '#!/bin/sh\nexit 0\n' }) // a swift on PATH does not make Linux a Mac
    expect(p.status).toBe(1)
    expect(p.stderr).toContain(`gate: REFUSED: this change touches Swift (${GUARD}) and this machine is not a Mac`)
    expect(p.stderr).toContain('land it from a Mac')
    expect(p.calls).toEqual([]) // not even the type check ran
  })
})

describe('the swift step builds the package with its tests, then runs them, and a failure of either refuses the gate', () => {
  const change = { [`${GUARD}/Tests/BridgeGuardTests/A.swift`]: 'let a = 2\n' }

  /** A stand-in swift: it logs each call with the folder and the width cap; `test` is the shell its test run does. */
  const fakeSwift = (test: string) =>
    '#!/bin/sh\necho "swift $(basename "$PWD") $*" >> "$CALLS"\n' +
    '[ "$1" = test ] || exit 0\necho "width=$SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH" >> "$CALLS"\n' +
    `${test}\n`
  const RAN = 'echo "Test run with 3 tests in 1 suite passed after 0.1 seconds."'
  const swiftCalls = (calls: string[]) => calls.filter((c) => c.startsWith('swift '))
  const noWidth = { SWT_EXPERIMENTAL_MAXIMUM_PARALLELIZATION_WIDTH: '' }

  it('a passing package is built once with its tests, then all its tests run once on that build', () => {
    const r = repo()
    r.commit(change)
    const p = r.run({ uname: 'Darwin', swift: fakeSwift(RAN), extra: noWidth })
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain(`gate: swift build (${GUARD}) ok`)
    const swift = swiftCalls(p.calls)
    expect(swift).toHaveLength(2)
    expect(swift[0]).toMatch(/^swift BridgeGuard build --build-tests/)
    expect(swift[1]).toMatch(/^swift BridgeGuard test --skip-build/)
    expect(swift[1]).not.toContain('--filter')
    // the same compiler flags both times (none under Xcode)
    expect(swift[1]?.split('--skip-build')[1]).toBe(swift[0]?.split('--build-tests')[1])
    expect(p.calls).toContain('width=')
  })

  it('a failing test refuses, though the build passed', () => {
    const r = repo()
    r.commit(change)
    const p = r.run({ uname: 'Darwin', swift: fakeSwift(`${RAN}\necho "a test failed" >&2\nexit 1`) })
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('a test failed')
    expect(p.stderr).toContain(`gate: REFUSED: swift build (${GUARD}) failed`)
    expect(p.stderr).not.toContain('gate: passed')
  })

  it('a test run that ran no test refuses, though it exits 0', () => {
    for (const out of [
      'true',
      'echo "Test run with 0 tests in 0 suites passed after 0.001 seconds."',
      'echo "Executed 0 tests, with 0 failures (0 unexpected) in 0.000 seconds"',
    ]) {
      const r = repo()
      r.commit(change)
      const p = r.run({ uname: 'Darwin', swift: fakeSwift(out) })
      expect(p.status, out).toBe(1)
      expect(p.stderr, out).toContain(`the swift tests of ${GUARD} ran no test`)
      expect(p.stderr, out).toContain(`gate: REFUSED: swift build (${GUARD}) failed`)
    }
  })

  it('a failing build refuses, and says which package', () => {
    const r = repo()
    r.commit(change)
    const p = r.run({
      uname: 'Darwin',
      swift: '#!/bin/sh\necho "error: \'=\' must have consistent whitespace" >&2\nexit 1\n',
    })
    expect(p.status).toBe(1)
    expect(p.stderr).toContain('must have consistent whitespace')
    expect(p.stderr).toContain(`gate: REFUSED: swift build (${GUARD}) failed`)
    expect(p.stderr).not.toContain('gate: passed')
  })
})
