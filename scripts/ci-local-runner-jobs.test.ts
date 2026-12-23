// gate-reads: .github/workflows/ci.yml
// The runner, part 2: the desktop and mobile jobs on main, e2e workers, status contexts (split from ci-local-runner.test.ts so the parts run side by side; the setup below is the same).
// scripts/ci-local.sh as the self-hosted runner uses it (docs/CI-LOCAL.md, "On the self-hosted runner"): what a cancelled run leaves behind
// (nothing: no held lock, no stale container, no half-started colima, no status stuck pending), what a status says and links to,
// where the scratch goes, and a Mac that slept warning by default. The same harness as ci-local-jobs.*.test.ts: a local
// "origin", a fake `gh` that records the statuses it is asked to post, fake `pnpm`/`docker`/`colima`/`sysctl`.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-local.sh')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

const dirs: string[] = []
const live: ChildProcess[] = []
afterEach(() => {
  for (const c of live.splice(0)) c.kill('SIGKILL')
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const BUN_PIN = /bun-version: ([\d.]+)/.exec(
  readFileSync(join(dirname(script), '../.github/workflows/ci.yml'), 'utf8'),
)?.[1]
function repo(jobs = '', tools: Record<string, string> = {}) {
  const T = mkdtempSync(join(tmpdir(), 'cilr-'))
  dirs.push(T)
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
  const src = join(T, 'src')
  mkdirSync(src, { recursive: true })
  git(src, 'init', '-q', '-b', 'main')
  writeFileSync(join(src, 'a.txt'), 'a\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'a')
  const origin = join(T, 'origin.git')
  git(T, 'clone', '-q', '--bare', src, origin)
  const clone = join(T, 'clone')
  git(T, 'clone', '-q', origin, clone)
  mkdirSync(join(clone, 'scripts'))
  const copy = join(clone, 'scripts', 'ci-local.sh')
  writeFileSync(copy, readFileSync(script, 'utf8').replace('\ncd "$WT"\n', `\n${jobs}\ncd "$WT"\n`))
  copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place
  // the helpers ci-local.sh runs from its own folder
  for (const h of ['ci-swift-retry.sh', 'ci-flake-vitest.ts'])
    writeFileSync(join(clone, 'scripts', h), readFileSync(join(dirname(script), h), 'utf8'))
  const bin = join(T, 'bin')
  mkdirSync(bin)
  const home = join(T, 'home')
  mkdirSync(home)
  const tool = (name: string, body: string) => fakeTool(bin, name, `#!/bin/bash\n${body}\n`)
  // `gh repo view` fails: a runner run gives the repository in CI_REPO and must not need it.
  tool('gh', 'case "$1" in repo) exit 1 ;; api) echo "$*" >> "$GH_LOG" ;; esac')
  tool('pnpm', 'exit 0')
  // the pinned bun when asked its version (ci-runner.sh run runs only that one), else nothing
  tool('bun', `[ "$1" = --version ] && echo ${BUN_PIN}; exit 0`)
  for (const [n, b] of Object.entries(tools)) tool(n, b)
  const env: Record<string, string> = {
    ...cleanEnv(),
    CI_MAX_LOAD: '0',
    CI_POLL: '0.05',
    CI_LOCK_TIMEOUT: '30',
    TALOS_CI_NESTED: '0',
    CI_SLOTS: '1',
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    GH_LOG: join(T, 'gh.log'),
    CALLS: join(T, 'calls'),
    TMPDIR: T,
  }
  const start = (args: string[], extra: Record<string, string> = {}) => {
    const child = spawn('bash', [copy, ...args], { cwd: clone, env: { ...env, ...extra } })
    live.push(child)
    let out = ''
    child.stdout?.on('data', (d) => {
      out += d
    })
    child.stderr?.on('data', (d) => {
      out += d
    })
    const done = new Promise<number>((r) => child.on('exit', (c, s) => r(c ?? (s ? 128 : -1))))
    return { child, done, out: () => out }
  }
  const cache = join(home, '.cache/talos-ci')
  const posted = () => (existsSync(env.GH_LOG as string) ? readFileSync(env.GH_LOG as string, 'utf8') : '')
  return {
    T,
    home,
    clone,
    git,
    start,
    env,
    cache,
    posted,
    tool,
    runs: () => readdirSync(join(cache, 'runs')),
    locks: () => (existsSync(join(cache, 'locks')) ? readdirSync(join(cache, 'locks')) : []),
  }
}
const repoArgs = { CI_REPO: 'owner/repo' }
const withStatus = ['--ref', 'HEAD']

describe('the desktop and mobile jobs on a commit that is already on main (push, dispatch or hand run)', () => {
  // The real job_desktop and job_mobile with the real path gate (scripts/ci-desktop-gate.sh), fake swift/xcode tools whose scripts
  // only leave markers. HEAD is pushed to origin/main first, as a push to main leaves it: the commit is its own merge-base with
  // main, so a path gate sees an empty diff.
  const swiftRepo = () => {
    const r = repo('', {
      swift: 'exit 0',
      xcodegen: 'exit 0',
      xcodebuild: 'echo "$@" >> "$HOME/xcodebuild-calls"',
      xcrun: 'exit 0', // the job boots and waits for its simulator through xcrun; never the real one
    })
    cpSync(join(here, 'ci-desktop-gate.sh'), join(r.clone, 'scripts/ci-desktop-gate.sh'))
    mkdirSync(join(r.clone, 'apps/desktop/scripts'), { recursive: true })
    writeFileSync(join(r.clone, 'apps/desktop/scripts/ci.sh'), '#!/bin/bash\ntouch "$HOME/desktop-ci-ran"\n')
    for (const d of [
      'App',
      'BridgeGuard',
      'TalosAudioCore',
      'TalosCrashCore',
      'TalosPushCore',
      'TalosRelayCore',
      'TalosShareCore',
    ])
      mkdirSync(join(r.clone, 'apps/mobile/ios', d), { recursive: true }) // git keeps a folder only if it holds a file
    for (const d of ['App', 'BridgeGuard', 'TalosAudioCore', 'TalosCrashCore', 'TalosPushCore', 'TalosRelayCore'])
      writeFileSync(join(r.clone, 'apps/mobile/ios', d, 'keep'), '')
    writeFileSync(join(r.clone, 'apps/mobile/ios/TalosShareCore/test.sh'), '#!/bin/bash\ntouch "$HOME/mobile-ci-ran"\n')
    r.git(r.clone, 'add', '-A')
    r.git(r.clone, 'commit', '-qm', 'swift apps')
    r.git(r.clone, 'push', '-q', 'origin', 'HEAD:main')
    const tmux = join(r.T, 'tmux')
    writeFileSync(tmux, "#!/bin/bash\necho 'tmux 3.5'\n")
    chmodSync(tmux, 0o755)
    return { r, env: { ...repoArgs, CI_TMUX_PATHS: tmux, TALOS_IOS_SIM: 'Test Phone' } }
  }

  it('missing xcodegen or xcodebuild is a failure on a Mac, and a recorded skip elsewhere; never "passed on"', async () => {
    for (const [os, state, text] of [
      ['Darwin', 'failure', 'FAILED'],
      ['Linux', 'success', 'skipped (xcodegen or xcodebuild is not installed'],
    ] as const) {
      const { r, env } = swiftRepo()
      r.tool('uname', `[ "$1" = -s ] && echo ${os} || /usr/bin/uname "$@"`)
      const run = r.start([...withStatus, '--jobs', 'mobile'], { ...env, CI_XCODE_TOOLS: 'no-such-xcode-tool' })
      expect(await run.done, os).toBe(os === 'Darwin' ? 1 : 0)
      const posted = r.posted()
      expect(posted, os).toMatch(new RegExp(`state=${state} .*local-ci/mobile`))
      expect(posted, os).not.toContain('passed on')
      if (os === 'Linux') expect(posted).toContain(text)
    }
  })
})

describe('CI_STATUS_PREFIX: a part of check, or a report-only job, posts outside the six (docs/CI-MACHINES.md)', () => {
  it('a part or report-only job is refused under local-ci/ (the default), so it can never post into a gating context', async () => {
    for (const job of ['bridge-shard-1', 'bridge-shard-2', 'vitest', 'stock-mac']) {
      const r = repo(`job_${job}() { :; }`)
      const run = r.start([...withStatus, '--jobs', job], repoArgs)
      expect(await run.done, job).toBe(64)
      expect(run.out(), job).toContain(`${job} cannot post under local-ci/`)
      expect(r.posted(), job).toBe('')
    }
  })
})
