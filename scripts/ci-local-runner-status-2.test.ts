// The runner, part 3b: what stays inside the run, and the small cases after it (split from ci-local-runner-status.test.ts so the parts run side by side; the setup below is the same).
// scripts/ci-local.sh as the self-hosted runner uses it (docs/CI-LOCAL.md, "On the self-hosted runner"): what a cancelled run leaves behind
// (nothing: no held lock, no stale container, no half-started colima, no status stuck pending), what a status says and links to,
// where the scratch goes, and a Mac that slept warning by default. The same harness as ci-local-jobs.*.test.ts: a local
// "origin", a fake `gh` that records the statuses it is asked to post, fake `pnpm`/`docker`/`colima`/`sysctl`.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  tool('bun', 'exit 0')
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

describe('what stays inside the run', () => {
  // The run's own shell holds the token (statuses): code under test never does. Setup's install and build run the commit's own
  // scripts; a job under the suites mutex runs its tests.
  it('setup (pnpm install, build) and a job under the suites mutex never see GH_TOKEN or GITHUB_TOKEN', async () => {
    const r = repo('job_check() { ci_mutex "$LOCKS" suites sh -c \'env | sort > "$HOME/suitesenv"\'; }', {
      pnpm: 'env | sort > "$HOME/pnpmenv.$1"; exit 0',
    })
    const run = r.start([...withStatus, '--jobs', 'check'], {
      ...repoArgs,
      GH_TOKEN: 'a-token',
      GITHUB_TOKEN: 'a-token',
    })
    expect(await run.done, run.out()).toBe(0)
    for (const f of ['pnpmenv.install', 'pnpmenv.build', 'suitesenv'])
      expect(readFileSync(join(r.home, f), 'utf8'), f).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN)=/m)
    expect(r.posted()).toContain('-X POST') // the run itself still posted
  })

  it('no job sees the runner settings or the token, though the run itself still uses them', async () => {
    const r = repo('job_env() { env | sort > "$HOME/jobenv"; }', {
      gh: 't=none; [ -n "$GH_TOKEN" ] && t=$GH_TOKEN; case "$1" in repo) exit 1 ;; api) echo "$* token=$t" >> "$GH_LOG" ;; esac',
    })
    const wtBase = join(r.T, 'wt-base')
    mkdirSync(wtBase)
    const run = r.start([...withStatus, '--jobs', 'env'], {
      ...repoArgs,
      CI_STATUS_WHERE: 'ci-runner',
      CI_STATUS_URL: 'https://example.test/runs/9',
      CI_SHA_FILE: join(r.T, 'sha'),
      CI_WT_BASE: wtBase,
      CI_SLEEP_GUARD: '0',
      GH_TOKEN: 'a-token',
      GITHUB_TOKEN: 'a-token',
    })
    expect(await run.done).toBe(0)
    // Every test a job starts that runs its own ci-local.sh (a fake repo, a fake gh) would otherwise post to this one's commit,
    // write this one's sha file, call itself ci-runner, and a job could post a pass for any commit with the token.
    expect(readFileSync(join(r.home, 'jobenv'), 'utf8')).not.toMatch(
      /^(CI_REPO|CI_STATUS_WHERE|CI_STATUS_URL|CI_SHA_FILE|CI_WT_BASE|CI_SLEEP_GUARD|GH_TOKEN|GITHUB_TOKEN)=/m,
    )
    // ... while the run's own statuses still carry all of it.
    expect(r.posted()).toMatch(
      /description=passed on ci-runner .*target_url=https:\/\/example.test\/runs\/9 token=a-token/,
    )
    expect(readFileSync(join(r.T, 'sha'), 'utf8').trim()).toMatch(/^[0-9a-f]{40}$/)
  })
})

describe('ci_kill_inside only ever kills what is inside a run worktree', () => {
  // The function with `lsof` and `kill` replaced: lsof lists a process whose cwd is wherever the test says, kill writes down who.
  const kills = (target: string, procCwd: string, cwd: string) => {
    const T = mkdtempSync(join(tmpdir(), 'cilk-'))
    dirs.push(T)
    const out = join(T, 'killed')
    const r = spawnSync(
      'bash',
      [
        '-c',
        `. "${script}"
lsof() { printf 'p4242\\nn%s\\n' "$PROC_CWD"; }
kill() { echo "$@" >> "$OUT"; }
ci_kill_inside "$TARGET"`,
      ],
      { cwd, env: { ...cleanEnv(), PROC_CWD: procCwd, OUT: out, TARGET: target }, encoding: 'utf8' },
    )
    expect(r.status).toBe(0)
    return existsSync(out) ? readFileSync(out, 'utf8').trim() : ''
  }
  const real = (d: string) => execFileSync('realpath', [d], { encoding: 'utf8' }).trim()

  it('an empty path is no path: it must not become the current directory', () => {
    const d = mkdtempSync(join(tmpdir(), 'cilk-d-'))
    dirs.push(d)
    expect(kills('', real(d), d)).toBe('')
  })
  it('and neither is the root: every process started from / would be a target', () => {
    expect(kills('/', '/', '/tmp')).toBe('')
  })
  it('a path that is not there kills nothing', () => {
    expect(kills('/no/such/worktree', '/no/such/worktree', '/tmp')).toBe('')
  })
  it('a real worktree: its processes, and only they', () => {
    const d = mkdtempSync(join(tmpdir(), 'cilk-wt-'))
    dirs.push(d)
    expect(kills(d, `${real(d)}/apps/web`, '/tmp')).toBe('-KILL 4242')
    expect(kills(d, '/elsewhere', '/tmp')).toBe('')
  })
})
