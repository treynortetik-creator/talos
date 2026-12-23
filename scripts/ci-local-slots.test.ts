// scripts/ci-local.sh slots and locks. The lock functions are tested by sourcing the script (it stops after them); the
// queue + head re-resolve end to end with a local "origin", a fake `gh` that records the statuses it is asked to post,
// and a job name that does not exist (so the run is quick and posts pending + failure).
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
// The machine running the tests may be busy: the load guard is off unless a test turns it on.
// CI_SLOTS and CI_MAX_SUITES 3: these tests fill three slots (the cap of 2 has its own test), whatever the run around them says
const base = {
  CI_MAX_LOAD: '0',
  CI_POLL: '0.05',
  CI_LOCK_TIMEOUT: '20',
  TALOS_CI_NESTED: '0',
  CI_SLOTS: '3',
  CI_MAX_SUITES: '3',
}
// These tests start real shells, and the check job runs them beside two other CI runs. What they prove is the order of
// events, so no test depends on how fast the machine is: a slow run takes longer, a stuck one still fails at `until`.
const WAIT_MS = 30_000
vi.setConfig({ testTimeout: scaled(4 * WAIT_MS), hookTimeout: scaled(4 * WAIT_MS) })

type Bg = { child: ChildProcess; out: () => string; done: Promise<number> }
const live: Bg[] = []
afterEach(() => {
  for (const b of live.splice(0)) b.child.kill('SIGKILL')
})

function src(code: string) {
  return `. "${script}"\n${code}`
}
function sh(code: string, env: Record<string, string> = {}) {
  const r = spawnSync('bash', ['-c', src(code)], { env: { ...cleanEnv(), ...base, ...env }, encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}
function bg(args: string[], env: Record<string, string> = {}, cwd?: string): Bg {
  const child = spawn('bash', args, { env: { ...cleanEnv(), ...base, ...env }, cwd })
  let out = ''
  child.stdout?.on('data', (d) => {
    out += d
  })
  child.stderr?.on('data', (d) => {
    out += d
  })
  const done = new Promise<number>((r) => child.on('exit', (c) => r(c ?? -1)))
  const b = { child, out: () => out, done }
  live.push(b)
  return b
}
const bgSh = (code: string, env: Record<string, string> = {}) => bg(['-c', src(code)], env)
async function until(what: string, ok: () => boolean, ms = WAIT_MS) {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}
const scratchDirs: string[] = []
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), 'cil-'))
  scratchDirs.push(d)
  return d
}
afterAll(() => {
  for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const what = (lock: string) => readFileSync(join(lock, 'what'), 'utf8').trim()

describe('ci-local.sh slots', () => {
  it('fills CI_SLOTS slots, then waits; a slot whose run died is taken over', async () => {
    const L = join(scratch(), 'locks')
    const holders = [1, 2, 3].map((i) => bgSh(`ci_acquire_slot "${L}" h${i} && echo "got slot $CI_SLOT"; sleep 60`))
    for (const h of holders) await until('a holder', () => h.out().includes('got slot'))
    expect(holders.map((h) => h.out().match(/got slot (\d)/)?.[1]).sort()).toEqual(['1', '2', '3'])

    const full = sh(`ci_acquire_slot "${L}" late`, { CI_LOCK_TIMEOUT: '1' })
    expect(full.code).not.toBe(0)
    expect(full.out).toMatch(/waiting for a free slot \(slot-1: h\d, slot-2: h\d, slot-3: h\d\)/)
    expect(full.out).toContain('lock timeout')

    const two = holders.find((h) => h.out().includes('got slot 2'))
    two?.child.kill('SIGKILL') // no cleanup runs: slot-2 is left behind with a dead owner
    await two?.done
    const next = sh(`ci_acquire_slot "${L}" next && echo "got slot $CI_SLOT"`)
    expect(next.out).toContain('took over slot-2 from a run that is gone')
    expect(next.out).toContain('got slot 2')
  })
})

describe('ci-local.sh queued runs', () => {
  function repo() {
    const T = scratch()
    const git = (cwd: string, ...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        cwd,
        encoding: 'utf8',
      }).trim()
    const srcDir = join(T, 'src')
    mkdirSync(srcDir)
    git(srcDir, 'init', '-q', '-b', 'main')
    writeFileSync(join(srcDir, 'a.txt'), 'a\n')
    git(srcDir, 'add', '-A')
    git(srcDir, 'commit', '-qm', 'a')
    const A = git(srcDir, 'rev-parse', 'HEAD')
    const origin = join(T, 'origin.git')
    git(T, 'clone', '-q', '--bare', srcDir, origin)
    git(origin, 'update-ref', 'refs/pull/7/head', A)
    git(srcDir, 'remote', 'add', 'origin', origin)
    const clone = join(T, 'clone')
    git(T, 'clone', '-q', origin, clone)
    mkdirSync(join(clone, 'scripts'))
    writeFileSync(join(clone, 'scripts', 'ci-local.sh'), readFileSync(script))
    copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place
    const bin = join(T, 'bin')
    mkdirSync(bin)
    fakeTool(bin, 'gh', '#!/bin/sh\ncase "$1" in repo) echo owner/repo ;; api) echo "$*" >> "$GH_LOG" ;; esac\n')
    fakeTool(bin, 'swift', '#!/bin/sh\nexit 0\n') // only so job_desktop gets past "is swift installed"
    // job_desktop fails without a usable tmux (the machine's own is not the test's business): a stand-in at a path of ours
    fakeTool(bin, 'tmux', "#!/bin/sh\necho 'tmux 3.5'\n")
    const home = join(T, 'home')
    mkdirSync(home)
    const env = {
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      GH_LOG: join(T, 'gh.log'),
      CI_SLOTS: '1',
      CI_TMUX_PATHS: join(bin, 'tmux'),
      TMPDIR: T,
    }
    const statuses = () => (existsSync(env.GH_LOG) ? readFileSync(env.GH_LOG, 'utf8').trim().split('\n') : [])
    const pushHead = (file: string) => {
      writeFileSync(join(srcDir, file), `${file}\n`)
      git(srcDir, 'add', '-A')
      git(srcDir, 'commit', '-qm', file)
      git(srcDir, 'push', '-q', origin, 'HEAD:refs/pull/7/head')
      return git(srcDir, 'rev-parse', 'HEAD')
    }
    const ciLocal = (...a: string[]) => bg([join(clone, 'scripts', 'ci-local.sh'), ...a], env, clone)
    const ciLocalWith = (extra: Record<string, string>, ...a: string[]) =>
      bg([join(clone, 'scripts', 'ci-local.sh'), ...a], { ...env, ...extra }, clone)
    return { A, env, home, clone, statuses, pushHead, ciLocal, ciLocalWith, git }
  }

  it('re-resolves the PR head after waiting for a slot, and posts statuses only for the commit it tested', async () => {
    const r = repo()
    const locks = join(r.home, '.cache', 'talos-ci', 'locks')
    const holder = bgSh(`ci_acquire_slot "${locks}" holder && echo HELD; sleep 60`, r.env)
    await until('the holder', () => holder.out().includes('HELD'))

    const run = r.ciLocal('--pr', '7', '--jobs', 'nope')
    await until('the run to queue', () => run.out().includes('waiting for a free slot (slot-1: holder)'))
    const B = r.pushHead('b.txt') // the PR gets a new commit while the run is queued
    holder.child.kill('SIGKILL') // and the run holding the only slot dies without cleaning up
    const code = await run.done

    expect(code).toBe(1) // the job does not exist, so it fails; that is all this run needs to do
    expect(run.out()).toContain('took over slot-1')
    expect(run.out()).toContain(
      `PR 7 head moved while queued (${r.A.slice(0, 7)} -> ${B.slice(0, 7)}); testing ${B.slice(0, 7)}`,
    )
    expect(run.out()).toContain(`ci-local: ${B.slice(0, 7)} (PR 7) slot 1/1, jobs: nope`)
    const posted = r.statuses()
    expect(posted.length).toBe(2)
    expect(posted.every((l) => l.includes(`repos/owner/repo/statuses/${B} `))).toBe(true)
    expect(posted.some((l) => l.includes(r.A))).toBe(false)
    expect(posted[0]).toContain('state=pending')
    expect(posted[1]).toContain('state=failure')
    expect(readdirSync(locks)).toEqual([]) // its slot is released
    expect(r.git(r.clone, 'for-each-ref', 'refs/talos-ci')).toBe('') // its private fetch ref is gone
    expect(r.git(r.clone, 'worktree', 'list').split('\n')).toHaveLength(1) // and its scratch worktree
  }, 30_000)
})
