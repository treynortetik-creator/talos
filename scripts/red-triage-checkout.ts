// scripts/red-triage-checkout.ts: the throwaway checkout red-triage reruns in, installed and built as CI's setup does it
// (scripts/ci-local.sh, setup_run), and the environment the reruns get. Never anyone's working tree: a `git worktree` of the sha under
// <cache>/triage-wt, removed on every way out (and, when a run was killed outright, by the next run's sweep).
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { runGroup, stopRequested } from './red-triage-run.ts'

export interface CheckoutOpts {
  repo: string
  cache: string
  /** the scripts folder (scripts/talos-machine.sh is read from it) */
  here: string
  sha: string
  sha7: string
  /** where the scratch folder goes (the temp dir) */
  tmpBase: string
  env: NodeJS.ProcessEnv
  /** seconds: pnpm install, pnpm build (600, 900) */
  limits?: { install: number; build: number }
}
export interface Checkout {
  root: string
  scratch: string
  env: NodeJS.ProcessEnv
  cleanup: () => void
}

const git = (cwd: string, ...a: string[]) =>
  spawnSync('git', a, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

/** The environment of a rerun: as CI's jobs have it (CI=true, a flake file, no proxy for localhost, the cache's browsers and bun), and no token. */
export function rerunEnv(
  base: NodeJS.ProcessEnv,
  cache: string,
  scratch: string,
  bunPin: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, CI: 'true', TALOS_NO_HOOKS: '1', GIT_TERMINAL_PROMPT: '0' }
  for (const k of [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
  ])
    delete env[k]
  env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1'
  // set, as CI sets it, so the Playwright configs start Chromium with --no-proxy-server; a file of our own, never the CI one
  env.CI_FLAKE_FILE = join(scratch, 'flakes.tsv')
  if (existsSync(join(cache, 'ms-playwright'))) env.PLAYWRIGHT_BROWSERS_PATH ??= join(cache, 'ms-playwright')
  if (existsSync(join(cache, 'bun-cache'))) env.BUN_INSTALL_CACHE_DIR ??= join(cache, 'bun-cache')
  if (bunPin && existsSync(join(cache, 'bun-bin', bunPin, 'bun')))
    env.PATH = `${join(cache, 'bun-bin', bunPin)}:${env.PATH}`
  return env
}

/** Whether a process with this pid is running (a process we may not signal still counts). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * A process's start time, the token scripts/ci-local/locks.sh `ci_proc_start` prints (the same two forms): Linux, /proc/<pid>/stat field
 * 22 with the boot id; elsewhere `ps -o lstart=` in the C locale and UTC. Empty when it cannot be told.
 */
export function procStart(pid: number): string {
  if (existsSync('/proc/self/stat')) {
    try {
      const after = readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').slice(-1)[0].trim().split(/\s+/)
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
        .replace(/[^0-9a-fA-F]/g, '')
        .slice(0, 12)
      return after.length >= 20 && boot ? `linux:${boot}:${after[19]}` : ''
    } catch {
      return ''
    }
  }
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return r.status === 0 ? r.stdout.trim() : ''
}
const comparable = (a: string, b: string) => a.startsWith('linux:') === b.startsWith('linux:')

/** Record this process as the owner of the checkout at `path`: <path>.pid beside it (never inside it, where a rerun would see it): pid, start time, host. */
export function writeOwner(path: string): void {
  writeFileSync(`${path}.pid`, `${process.pid}\n${procStart(process.pid)}\n${hostname()}\n`)
}

/** What the owner record of `path` says: alive (that process still runs), dead, another host's, or none (no record, or one that cannot be read). */
function ownerState(path: string): 'alive' | 'dead' | 'foreign' | 'none' {
  let lines: string[]
  try {
    lines = readFileSync(`${path}.pid`, 'utf8').split('\n')
  } catch {
    return 'none'
  }
  const pid = Number(lines[0])
  if (!Number.isInteger(pid) || pid <= 0) return 'none'
  if (lines[2] !== hostname()) return 'foreign'
  if (!alive(pid)) return 'dead'
  const then = lines[1] ?? ''
  const now = then ? procStart(pid) : ''
  // a pid that runs but started at another time is another process (a reused pid); no answer from ps is not proof it is gone
  return now && comparable(now, then) && now !== then ? 'dead' : 'alive'
}

/**
 * The record git keeps of a checkout (<git dir>/worktrees/<name>), read from the checkout's .git file (a relative path is read from the
 * checkout). Only one that is under the repo's own worktrees folder and whose own `gitdir` points back at this checkout's .git: a copy of
 * someone else's worktree points at their record, which is not ours to delete.
 */
function adminOf(dir: string, repo: string): string | undefined {
  try {
    const m = readFileSync(join(dir, '.git'), 'utf8').match(/^gitdir: (.+)$/m)
    if (!m?.[1]) return undefined
    const common = git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir').stdout.trim()
    const admin = realpathSync(resolve(dir, m[1].trim()))
    if (dirname(admin) !== join(realpathSync(common), 'worktrees')) return undefined
    const back = readFileSync(join(admin, 'gitdir'), 'utf8').trim()
    return realpathSync(resolve(admin, back)) === join(realpathSync(dir), '.git') ? admin : undefined
  } catch {
    return undefined
  }
}

const rmTree = (p: string) => rmSync(p, { recursive: true, force: true })

/**
 * Remove a checkout without `git worktree remove` (which follows a symlink and deletes what it points at). The folder is renamed to
 * <base>/.trash-<pid> first, which is instant, so its name is free and a kill in the middle of the slow delete leaves a folder the next
 * sweep removes at any age; then git's record of it goes, then the folder.
 */
export function removeCheckout(root: string, repo: string, rm: (p: string) => void = rmTree): void {
  const admin = adminOf(root, repo)
  const trash = join(dirname(root), `.trash-${process.pid}`)
  let target = root
  try {
    rmTree(trash) // a leftover of ours, from an earlier checkout in this process
    renameSync(root, trash)
    target = trash
    writeOwner(trash) // whoever deletes it owns it
  } catch {}
  rmTree(`${root}.pid`)
  if (admin) rmTree(admin)
  rm(target)
  if (target === trash) rmTree(`${trash}.pid`)
}

/**
 * Remove the checkouts under `base` that an earlier run that was killed outright left: those older than `ageMs`, and any .trash-<pid>
 * folder at any age. Never one whose owner process (its <name>.pid record: pid, start time, host) is still running, nor one owned from
 * another host, never a symlink, and never anything that does not resolve to a place inside `base`. The removed paths.
 */
export function sweepOld(base: string, repo: string, ageMs: number, now: number): string[] {
  const gone: string[] = []
  if (!existsSync(base)) return gone
  let realBase: string
  try {
    realBase = realpathSync(base)
  } catch {
    return gone
  }
  for (const n of readdirSync(base)) {
    const p = join(base, n)
    try {
      const st = lstatSync(p)
      if (n.endsWith('.pid')) {
        if (st.isFile() && !existsSync(p.slice(0, -4))) rmTree(p) // the record of a checkout that is gone
        continue
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      if (!realpathSync(p).startsWith(realBase + sep)) continue
      const trash = /^\.trash-(\d+)$/.exec(n)
      const owner = ownerState(p)
      if (owner === 'alive' || owner === 'foreign') continue
      if (owner === 'none' && trash && alive(Number(trash[1]))) continue
      if (!trash && now - st.mtimeMs <= ageMs) continue
      if (trash) {
        rmTree(p)
        rmTree(`${p}.pid`)
      } else removeCheckout(p, repo)
      gone.push(p)
    } catch {}
  }
  return gone
}

/** Make the checkout; `why` says what failed, and nothing is left behind then. */
export async function prepareCheckout(o: CheckoutOpts): Promise<{ checkout?: Checkout; why?: string }> {
  const base = join(o.cache, 'triage-wt')
  mkdirSync(base, { recursive: true })
  sweepOld(base, o.repo, 2 * 3600_000, Date.now())
  const scratch = mkdtempSync(join(o.tmpBase, 'red-triage-'))
  const root = mkdtempSync(join(base, `${o.sha7}.`))
  const cleanup = () => {
    try {
      removeCheckout(root, o.repo)
    } finally {
      rmTree(scratch)
    }
  }
  try {
    writeOwner(root)
    const add = git(o.repo, 'worktree', 'add', '-q', '--detach', root, o.sha)
    if (add.status !== 0) {
      cleanup()
      return { why: `cannot make a checkout of ${o.sha7}: ${(add.stderr || '').trim().split('\n')[0]}` }
    }
    const pin = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8').match(
      /^ *bun-version: *([0-9][0-9.]*)/m,
    )?.[1]
    const env = rerunEnv(o.env, o.cache, scratch, pin)
    if (!env.TALOS_TEST_TIME_FACTOR) {
      // The factor CI would pick (scripts/talos-machine.sh), once, for every rerun, as CI does: worked out here, before the load starts
      // (the burners come with the loaded reruns), so it is the machine's own load, not ours. TALOS_TEST_TIME_FACTOR set beforehand wins.
      const f = spawnSync(
        'bash',
        [
          '-c',
          '. "$1/talos-machine.sh"; talos_time_factor "$(cores_here)"; printf %s "$TALOS_TEST_TIME_FACTOR"',
          'x',
          o.here,
        ],
        { encoding: 'utf8', env },
      )
      if (f.status === 0 && /^[1-4]$/.test(f.stdout)) env.TALOS_TEST_TIME_FACTOR = f.stdout
    }
    const lim = o.limits ?? { install: 600, build: 900 }
    for (const [step, limit] of [
      [['pnpm', 'install', '--frozen-lockfile'], lim.install],
      [['pnpm', 'build'], lim.build],
    ] as const) {
      const r = await runGroup([...step], { limit, env, cwd: root })
      if (r.exit !== 0) {
        cleanup()
        const last = r.out.trim().split('\n').slice(-1)[0] ?? ''
        return {
          why: stopRequested()
            ? 'stopped'
            : `${step.slice(0, 2).join(' ')} failed in the checkout (exit ${r.exit}${r.exit === 143 ? ', stopped' : ''}): ${last}`,
        }
      }
    }
    return { checkout: { root, scratch, env, cleanup } }
  } catch (e) {
    cleanup()
    return { why: `the checkout could not be made ready: ${(e as Error).message.split('\n')[0]}` }
  }
}
