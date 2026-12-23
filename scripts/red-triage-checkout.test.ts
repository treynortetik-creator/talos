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
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { prepareCheckout, sweepOld } from './red-triage-checkout.ts'
import { HERE, resetStop } from './red-triage-run.ts'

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
})

describe('the sweep of old checkouts', () => {
  const old = () => new Date(Date.now() - 3 * 3600_000)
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
})
