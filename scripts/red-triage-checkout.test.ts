// scripts/red-triage-checkout.ts and red-triage-io.ts: the throwaway checkout the reruns happen in (a real git repo, a fake pnpm), the
// environment the reruns get, the sweep of old checkouts, and the files the report is posted through. Nothing here runs a real install,
// build or test, and nothing is posted.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { prepareCheckout, procStart, removeCheckout, sweepOld, writeOwner } from './red-triage-checkout.ts'
import { postAlert, runnerCiWorkers } from './red-triage-io.ts'
import { HERE, requestStop, resetStop, runGroup } from './red-triage-run.ts'

vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
afterEach(() => resetStop())
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  dirs.push(d)
  return d
}
const GIT_ENV = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@example.com',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@example.com',
}

/** A repo with one commit that has the workflow file the bun pin is read from, a cache folder, and a fake pnpm that records what it saw. */
function lab() {
  const d = tmp('rt-co-')
  const repo = join(d, 'repo')
  mkdirSync(join(repo, '.github/workflows'), { recursive: true })
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env: GIT_ENV, encoding: 'utf8' })
  git(repo, 'init', '-q')
  writeFileSync(
    join(repo, '.github/workflows/ci.yml'),
    'jobs:\n  x:\n    steps:\n      - with:\n          bun-version: 1.4.4\n',
  )
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'one')
  const sha = git(repo, 'rev-parse', 'HEAD').stdout.trim()
  const bin = join(d, 'bin')
  mkdirSync(bin)
  const seen = join(d, 'seen')
  mkdirSync(seen)
  writeFileSync(
    join(bin, 'pnpm'),
    `#!/usr/bin/env bash
n="$1"; printf '%s %s\\n' "$PWD" "$*" >> "${seen}/calls"
env > "${seen}/env.$n"
[ "\${FAKE_PNPM_FAIL:-}" = "$n" ] && { echo "ERR_PNPM fake failure of $n"; exit 1; }
[ "\${FAKE_PNPM_SLEEP:-}" = "$n" ] && sleep 30
exit 0
`,
  )
  chmodSync(join(bin, 'pnpm'), 0o755)
  const cache = join(d, 'cache')
  mkdirSync(cache)
  const scratchBase = join(d, 'tmp')
  mkdirSync(scratchBase)
  const base = {
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: d,
    GH_TOKEN: 'gh-secret',
    GITHUB_TOKEN: 'gh-secret-2',
    http_proxy: 'http://proxy.example.com:3128',
    HTTPS_PROXY: 'http://proxy.example.com:3128',
    CI_FLAKE_FILE: join(cache, 'flakes.tsv'),
  } as NodeJS.ProcessEnv
  const opts = ({ env, ...extra }: { env?: Record<string, string>; sha?: string; sha7?: string } = {}) => ({
    repo,
    cache,
    here: HERE,
    sha,
    sha7: sha.slice(0, 7),
    tmpBase: scratchBase,
    ...extra,
    env: { ...base, ...env },
  })
  const worktrees = () =>
    git(repo, 'worktree', 'list', '--porcelain')
      .stdout.split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice(9))
  return { d, repo, sha, cache, scratchBase, seen, git, opts, worktrees, base }
}
const wtBase = (cache: string) => join(cache, 'triage-wt')
const left = (p: string) => (existsSync(p) ? readdirSync(p) : [])

describe('prepareCheckout', () => {
  it("installs and builds in a worktree of the sha, with CI's environment and none of the owner's secrets", async () => {
    const L = lab()
    const r = await prepareCheckout(L.opts())
    expect(r.why).toBeUndefined()
    const co = r.checkout as NonNullable<typeof r.checkout>
    expect(co.root.startsWith(wtBase(L.cache))).toBe(true)
    expect(L.worktrees().some((w) => w.endsWith(co.root.split('/').pop() as string))).toBe(true)
    const calls = readFileSync(join(L.seen, 'calls'), 'utf8').trim().split('\n')
    const real = (p: string) => spawnSync('realpath', [p], { encoding: 'utf8' }).stdout.trim()
    expect(calls).toEqual([`${real(co.root)} install --frozen-lockfile`, `${real(co.root)} build`])
    const env = readFileSync(join(L.seen, 'env.install'), 'utf8')
    expect(env).not.toMatch(/^GH_TOKEN=|^GITHUB_TOKEN=|^http_proxy=|^HTTPS_PROXY=/m)
    expect(env).toMatch(/^CI=true$/m)
    expect(env).toMatch(/^TALOS_NO_HOOKS=1$/m)
    expect(env).toMatch(/^NO_PROXY=localhost,127\.0\.0\.1$/m)
    // the flake file is a scratch one: the one CI reads is never written
    const ff = env.match(/^CI_FLAKE_FILE=(.*)$/m)?.[1] ?? ''
    expect(ff.startsWith(co.scratch)).toBe(true)
    expect(ff).not.toBe(join(L.cache, 'flakes.tsv'))
    // the time factor was worked out (talos-machine.sh sourced from the scripts folder), not left unset
    expect(env).toMatch(/^TALOS_TEST_TIME_FACTOR=[1-4]$/m)
    co.cleanup()
    expect(left(wtBase(L.cache))).toEqual([])
    expect(L.worktrees()).toHaveLength(1)
    expect(existsSync(co.scratch)).toBe(false)
  })

  it.each(['install', 'build'])(
    'a failed pnpm %s says so and leaves no checkout, worktree entry or scratch folder',
    async (step) => {
      const L = lab()
      const r = await prepareCheckout(L.opts({ env: { FAKE_PNPM_FAIL: step } }))
      expect(r.checkout).toBeUndefined()
      expect(r.why).toContain(`pnpm ${step}`)
      expect(r.why).toContain('ERR_PNPM fake failure')
      expect(left(wtBase(L.cache))).toEqual([])
      expect(L.worktrees()).toHaveLength(1)
      expect(left(L.scratchBase)).toEqual([])
    },
  )

  it('a sha the repository does not have is said, and nothing is left', async () => {
    const L = lab()
    const r = await prepareCheckout(L.opts({ sha: '0'.repeat(40), sha7: '0000000' }))
    expect(r.why).toMatch(/cannot make a checkout/)
    expect(left(wtBase(L.cache))).toEqual([])
    expect(left(L.scratchBase)).toEqual([])
  })

  it('an exception after the worktree is made (a commit with no workflow file) is cleaned up, never thrown', async () => {
    const L = lab()
    L.git(L.repo, 'rm', '-q', '.github/workflows/ci.yml')
    L.git(L.repo, 'commit', '-qm', 'no workflow')
    const sha = L.git(L.repo, 'rev-parse', 'HEAD').stdout.trim()
    const r = await prepareCheckout(L.opts({ sha, sha7: sha.slice(0, 7) }))
    expect(r.checkout).toBeUndefined()
    expect(r.why).toMatch(/ci\.yml|ENOENT/)
    expect(left(wtBase(L.cache))).toEqual([])
    expect(L.worktrees()).toHaveLength(1)
    expect(left(L.scratchBase)).toEqual([])
  })

  it('a stop asked for while pnpm runs ends the setup and removes the checkout', async () => {
    const L = lab()
    const p = prepareCheckout(L.opts({ env: { FAKE_PNPM_SLEEP: 'install' } }))
    const until = Date.now() + scaled(20_000)
    while (!existsSync(join(L.seen, 'calls')) && Date.now() < until) await new Promise((r) => setTimeout(r, scaled(50)))
    requestStop()
    const r = await p
    expect(r.checkout).toBeUndefined()
    expect(r.why).toMatch(/stopped/)
    expect(left(wtBase(L.cache))).toEqual([])
    expect(L.worktrees()).toHaveLength(1)
  })

  it('removes a checkout an earlier run left behind (older than the age), keeps a new one, and prunes no other worktree', async () => {
    const L = lab()
    const old = join(wtBase(L.cache), 'abc1234.OLD1')
    const fresh = join(wtBase(L.cache), 'abc1234.NEW1')
    mkdirSync(wtBase(L.cache), { recursive: true })
    for (const w of [old, fresh]) L.git(L.repo, 'worktree', 'add', '-q', '--detach', w, L.sha)
    const long = new Date(Date.now() - 3 * 3600_000)
    utimesSync(old, long, long)
    // someone else's worktree whose folder is gone: `git worktree prune` would drop its record, so it must stay
    const other = join(L.d, 'someone-elses')
    L.git(L.repo, 'worktree', 'add', '-q', '--detach', other, L.sha)
    rmSync(other, { recursive: true })
    const removed = sweepOld(wtBase(L.cache), L.repo, 2 * 3600_000, Date.now())
    expect(removed).toEqual([old])
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(L.git(L.repo, 'worktree', 'list', '--porcelain').stdout).toContain('someone-elses')
    const r = await prepareCheckout(L.opts())
    expect(r.checkout).toBeDefined()
    r.checkout?.cleanup()
    expect(L.git(L.repo, 'worktree', 'list', '--porcelain').stdout).toContain('someone-elses')
  })
})

describe('the sweep of old checkouts', () => {
  const old = () => new Date(Date.now() - 3 * 3600_000)
  const deadPid = () => Number(spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim())
  // an owner record by hand: pid, process start, host
  const record = (path: string, pid: number, start: string, host: string) =>
    writeFileSync(`${path}.pid`, `${pid}\n${start}\n${host}\n`)
  const sweep = (L: ReturnType<typeof lab>) => sweepOld(wtBase(L.cache), L.repo, 2 * 3600_000, Date.now())
  const checkout = (L: ReturnType<typeof lab>, name: string) => {
    mkdirSync(wtBase(L.cache), { recursive: true })
    const w = join(wtBase(L.cache), name)
    L.git(L.repo, 'worktree', 'add', '-q', '--detach', w, L.sha)
    utimesSync(w, old(), old())
    return w
  }
  it('never follows a symlink: a link in the folder to a live worktree elsewhere leaves that worktree alone', () => {
    const L = lab()
    const real = join(L.d, 'a-real-worktree')
    L.git(L.repo, 'worktree', 'add', '-q', '--detach', real, L.sha)
    mkdirSync(wtBase(L.cache), { recursive: true })
    const link = join(wtBase(L.cache), 'abc1234.LINK')
    symlinkSync(real, link)
    lutimesSync(link, old(), old())
    utimesSync(real, old(), old())
    expect(sweep(L)).toEqual([])
    expect(existsSync(real)).toBe(true)
    expect(existsSync(join(real, '.git'))).toBe(true)
    expect(L.git(L.repo, 'worktree', 'list', '--porcelain').stdout).toContain('a-real-worktree')
  })
  it('skips a checkout whose owner process is running, removes one whose owner is gone', () => {
    const L = lab()
    const mine = checkout(L, 'abc1234.LIVE')
    const dead = checkout(L, 'abc1234.DEAD')
    writeOwner(mine)
    record(dead, deadPid(), procStart(process.pid), hostname())
    expect(sweep(L)).toEqual([dead])
    expect(existsSync(mine)).toBe(true)
    expect(existsSync(`${dead}.pid`)).toBe(false) // its record goes with it
    expect(L.git(L.repo, 'worktree', 'list', '--porcelain').stdout).not.toContain('abc1234.DEAD')
  })
  it('a pid that is running but is another process now (it started at another time) is not the owner', () => {
    const L = lab()
    const reused = checkout(L, 'abc1234.REUSE')
    record(reused, process.pid, `${procStart(process.pid)}x`, hostname())
    expect(sweep(L)).toEqual([reused])
    expect(existsSync(reused)).toBe(false)
  })
  it("an owner on another machine is never judged by this machine's pids: its checkout stays", () => {
    const L = lab()
    const theirs = checkout(L, 'abc1234.THEIRS')
    record(theirs, deadPid(), 'x', 'another-machine')
    expect(sweep(L)).toEqual([])
    expect(existsSync(theirs)).toBe(true)
  })
  it('the owner record is beside the checkout, never inside it, and goes with it', async () => {
    const L = lab()
    const r = await prepareCheckout(L.opts())
    const co = r.checkout as NonNullable<typeof r.checkout>
    expect(readFileSync(`${co.root}.pid`, 'utf8').split('\n')).toEqual([
      String(process.pid),
      procStart(process.pid),
      hostname(),
      '',
    ])
    expect(readdirSync(co.root)).not.toContain('.red-triage-pid')
    expect(L.git(co.root, 'status', '--porcelain').stdout).toBe('') // a rerun never sees an untracked file of ours
    co.cleanup()
    expect(left(wtBase(L.cache))).toEqual([])
  })
  it('a record whose checkout is gone is removed', () => {
    const L = lab()
    mkdirSync(wtBase(L.cache), { recursive: true })
    record(join(wtBase(L.cache), 'abc1234.GONE'), deadPid(), 'x', hostname())
    sweep(L)
    expect(left(wtBase(L.cache))).toEqual([])
  })
  it('a copy of a builder worktree in the folder is removed without touching the real worktree git record', () => {
    const L = lab()
    const real = join(L.d, 'builder-worktree')
    L.git(L.repo, 'worktree', 'add', '-q', '--detach', real, L.sha)
    mkdirSync(wtBase(L.cache), { recursive: true })
    const copy = join(wtBase(L.cache), 'abc1234.COPY')
    spawnSync('cp', ['-R', real, copy])
    utimesSync(copy, old(), old())
    const admin = join(L.repo, '.git', 'worktrees', 'builder-worktree')
    expect(existsSync(admin)).toBe(true)
    sweep(L)
    expect(existsSync(copy)).toBe(false)
    expect(existsSync(admin)).toBe(true) // the record of the real one
    expect(L.git(L.repo, 'worktree', 'list', '--porcelain').stdout).toContain('builder-worktree')
    expect(existsSync(join(real, '.git'))).toBe(true)
  })
  it('a .git file with a relative path is read from the checkout, not the folder the process runs in', () => {
    const L = lab()
    const w = checkout(L, 'abc1234.REL')
    const admin = readFileSync(join(w, '.git'), 'utf8').replace('gitdir: ', '').trim()
    writeFileSync(join(w, '.git'), `gitdir: ${relative(realpathSync(w), realpathSync(admin))}\n`)
    expect(sweep(L)).toEqual([w]) // this process runs somewhere else: a path read against it points nowhere
    expect(existsSync(admin)).toBe(false) // its own record is gone too
  })
  it('a checkout is renamed to .trash-<pid> before it is deleted, so a kill during the delete leaves a trash folder the next sweep removes at any age', () => {
    const L = lab()
    const root = checkout(L, 'abc1234.KILL')
    writeOwner(root)
    // the delete is cut off (a KILL): rm throws
    expect(() =>
      removeCheckout(root, L.repo, () => {
        throw new Error('killed')
      }),
    ).toThrow('killed')
    expect(existsSync(root)).toBe(false) // the name is free at once
    const trash = join(wtBase(L.cache), `.trash-${process.pid}`)
    expect(existsSync(trash)).toBe(true)
    // its owner is running: left alone while it works
    expect(sweep(L)).toEqual([])
    // its owner is gone, and it is brand new: removed
    record(trash, deadPid(), 'x', hostname())
    expect(sweep(L)).toEqual([trash])
    expect(left(wtBase(L.cache))).toEqual([])
    expect(L.git(L.repo, 'worktree', 'list', '--porcelain').stdout).not.toContain('abc1234.KILL')
  })
})

describe('runGroup and a stop', () => {
  it('no command starts once a stop was asked for', async () => {
    requestStop()
    const d = tmp('rt-stop-')
    const f = join(d, 'ran')
    const r = await runGroup(['sh', '-c', `echo x > ${f}`], { limit: 5, env: process.env })
    expect(r.exit).toBe(143)
    expect(existsSync(f)).toBe(false)
  })
})

describe('the runner .env', () => {
  it("reads the CI_WORKERS the owner's CPU window put in a runner's .env, whichever runner has it", () => {
    const home = tmp('rt-home-')
    expect(runnerCiWorkers(home)).toBeUndefined()
    mkdirSync(join(home, 'actions-runner-2'))
    writeFileSync(join(home, 'actions-runner-2', '.env'), 'LANG=en_US.UTF-8\nCI_WORKERS=5\n')
    expect(runnerCiWorkers(home)).toBe('5')
    writeFileSync(join(home, 'actions-runner-2', '.env'), 'CI_WORKERS=\n')
    expect(runnerCiWorkers(home)).toBeUndefined()
  })
})

describe('postAlert', () => {
  it('two reports for one sha in one second are two messages, the first untouched', () => {
    const d = tmp('rt-post-')
    const a = postAlert(d, 'first\n', 'abc1234', 1_700_000_000)
    const b = postAlert(d, 'second\n', 'abc1234', 1_700_000_000)
    expect(a).not.toBe(b)
    expect(readFileSync(a, 'utf8')).toBe('first\n')
    expect(readFileSync(b, 'utf8')).toBe('second\n')
    expect(readdirSync(d).every((n) => n.endsWith('-triage.txt') || /-triage-\d+\.txt$/.test(n))).toBe(true)
    expect(readdirSync(d).filter((n) => n.startsWith('.'))).toEqual([]) // no half-written part file left
  })
})
