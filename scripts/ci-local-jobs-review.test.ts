// Regression tests for the faster local CI. Each test pins one bug that was found and fixed. Same
// approach as ci-local-jobs.*.test.ts: the real script in a clone of a small repo, a fake `gh` that records statuses, and
// fake `pnpm` and `bun` that source $HOME/fake-hook, so a test can act inside a real step without replacing the script's
// own functions. Nothing here runs a real suite. A fake home means real slots and locks are never touched.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-local.sh')
vi.setConfig({ testTimeout: scaled(90_000), hookTimeout: scaled(90_000) })

const dirs: string[] = []
const live: ChildProcess[] = []
const tidy: (() => void)[] = []
afterEach(() => {
  for (const c of live.splice(0)) c.kill('SIGKILL')
  for (const f of tidy.splice(0)) f()
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const until = (cond: () => boolean) => vi.waitUntil(cond, { timeout: scaled(30_000), interval: 25 })

/** Bounded, so a job the test leaves behind ends by itself: `waitfor <file>` gives up after 30 s. */
const waitfor = `waitfor() { local i; for i in $(seq 1 600); do [ -f "$1" ] && return 0; sleep 0.05; done; return 1; }`

function repo(jobs = '') {
  const T = mkdtempSync(join(tmpdir(), 'cijr-'))
  dirs.push(T)
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
  const src = join(T, 'src')
  mkdirSync(join(src, 'apps/bridge/scripts'), { recursive: true })
  git(src, 'init', '-q', '-b', 'main')
  writeFileSync(join(src, 'a.txt'), 'a\n')
  writeFileSync(join(src, 'apps/bridge/scripts/test-parallel.ts'), '// stand-in\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'a')
  const first = git(src, 'rev-parse', 'HEAD')
  writeFileSync(join(src, 'a.txt'), 'b\n')
  git(src, 'commit', '-qam', 'b')
  const second = git(src, 'rev-parse', 'HEAD')
  const origin = join(T, 'origin.git')
  git(T, 'clone', '-q', '--bare', src, origin)
  const clone = join(T, 'clone')
  git(T, 'clone', '-q', origin, clone)
  mkdirSync(join(clone, 'scripts'))
  const copy = join(clone, 'scripts', 'ci-local.sh')
  writeFileSync(copy, readFileSync(script, 'utf8').replace('\ncd "$WT"\n', `\n${waitfor}\n${jobs}\ncd "$WT"\n`))
  copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place
  const bin = join(T, 'bin')
  mkdirSync(bin)
  const home = join(T, 'home')
  mkdirSync(home)
  const tool = (name: string, body: string) => fakeTool(bin, name, `#!/bin/bash\n${body}\n`)
  tool('gh', 'case "$1" in repo) echo owner/repo ;; api) echo "$*" >> "$GH_LOG" ;; esac')
  const fake = (n: string) => `echo "${n} $*" >> "$CALLS"; [ ! -f "$HOME/fake-hook" ] || . "$HOME/fake-hook"; exit 0`
  tool('pnpm', fake('pnpm'))
  tool('bun', fake('bun'))
  const env = {
    ...cleanEnv(),
    CI_MAX_LOAD: '0',
    CI_POLL: '0.05',
    CI_LOCK_TIMEOUT: '30',
    TALOS_CI_NESTED: '0',
    TALOS_CI_CACHE: '',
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
  const at = (f: string) => join(home, f)
  const touch = (f: string) => writeFileSync(at(f), '')
  const posted = () => (existsSync(env.GH_LOG) ? readFileSync(env.GH_LOG, 'utf8') : '')
  return { T, home, first, second, start, at, touch, posted, env }
}
const noStatus = ['--no-status']

describe('review #96: one run per commit', () => {
  const inFlight = (b: { out: () => string }, ranTwice: () => boolean) =>
    until(() => b.out().includes('already being tested') || ranTwice())

  // A passed job of a run without --full is not an answer to --full either: it left tests out (scripts/test-groups.txt). So --full is part of the key.
  it.each([
    ['--full', 2],
    ['', 1],
  ])(
    'a run with %j waiting behind a run without --full that passed runs the job %i time(s) in all',
    async (flag, expected) => {
      const r = repo(`
job_x() { echo ran >> "$HOME/runs"; waitfor "$HOME/go"; }`)
      const count = () => (existsSync(r.at('runs')) ? readFileSync(r.at('runs'), 'utf8').trim().split('\n').length : 0)
      const a = r.start([...noStatus, '--ref', 'HEAD', '--jobs', 'x'], { CI_SLOTS: '2' })
      await until(() => count() === 1)
      const b = r.start([...noStatus, ...(flag ? [flag] : []), '--ref', 'HEAD', '--jobs', 'x'], { CI_SLOTS: '2' })
      await inFlight(b, () => count() > 1)
      r.touch('go')
      await a.done
      if (count() < expected) await until(() => count() === expected)
      r.touch('go')
      expect(await b.done).toBe(0)
      expect(count()).toBe(expected)
    },
  )

  // B starts while A still holds the commit, so B waits and takes A's failure. A holds until the test has seen B waiting
  // (B's "already being tested" line), so no timing decides whether the runs overlap.
  it('a different job list on the same commit cannot overwrite a failure with a pass', async () => {
    const r = repo(`
job_flaky() { echo ran >> "$HOME/flaky-runs"; touch "$HOME/a-in"; waitfor "$HOME/b-waiting"; return 1; }
job_other() { :; }`)
    const a = r.start(['--ref', 'HEAD', '--jobs', 'flaky'], { CI_SLOTS: '2' })
    await until(() => existsSync(r.at('a-in')))
    const b = r.start(['--ref', 'HEAD', '--jobs', 'flaky,other'], { CI_SLOTS: '2' })
    await until(() => b.out().includes('already being tested'))
    r.touch('b-waiting')
    expect(await a.done).toBe(1)
    await b.done
    const flaky = r
      .posted()
      .split('\n')
      .filter((l) => l.includes('context=local-ci/flaky') && !l.includes('state=pending'))
    expect(flaky.at(-1)).toContain('state=failure')
    expect(readFileSync(r.at('flaky-runs'), 'utf8').trim().split('\n')).toHaveLength(1)
  })
})
