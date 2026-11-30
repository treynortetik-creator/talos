// scripts/red-triage-run.ts: how red-triage reruns a file: the command for each runner, a process-group limit, and how one rerun's output is
// read for one failure. Starts nothing on import. The group limit is scripts/gate/group-run.pl (the gate's): INT, then TERM, then KILL
// to the command's own group, so Playwright takes its web server down; a perl `alarm` + `exec` would leave the children.
import { type ChildProcess, spawn } from 'node:child_process'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Evidence, judge, type ReportItem, type RunResult } from './red-triage-label.ts'
import { type Failure, parseFailures } from './red-triage-parse.ts'

export const HERE = dirname(fileURLToPath(import.meta.url))
const GROUP_RUN = join(HERE, 'gate', 'group-run.pl')
const KEEP = 8_000_000 // the most output kept of one run

/** Burners for the load: every logical core, or two fewer while the owner's CPU window is on (a runner with CI_WORKERS set in its .env). */
export const burnCores = (ncpu: number, ownerWindow: boolean): number => Math.max(1, ownerWindow ? ncpu - 2 : ncpu)

/** CI's own worker count (scripts/ci-local.sh): 40% of the cores, at least 2; a CI_WORKERS that is a whole number wins. */
export function ciWorkers(ncpu: number, env: string | undefined): number {
  const n = Number(env)
  if (env !== undefined && /^\d+$/.test(env) && n >= 1) return n
  return Math.max(2, Math.floor((ncpu * 2) / 5))
}

let stopping = false
/** A stop was asked for (a signal): no command starts after it, and the loops end at their next look. */
export const stopRequested = (): boolean => stopping
const active = new Set<ChildProcess>()
/** Ask for the stop: no command starts after this, and each command running is told to stop (group-run.pl: INT, then TERM, then KILL, to its group). */
export const requestStop = (): void => {
  stopping = true
  for (const c of active) c.kill('SIGTERM')
}
export const resetStop = (): void => {
  stopping = false
}

export interface GroupResult {
  exit: number
  out: string
  timedOut: boolean
  /** a loaded rerun whose burner ended on its own (so it ran with no load): why; its result is not a loaded one */
  loadLost?: string
}
/** Run a command in its own process group for at most `limit` seconds (exit 142 and timedOut at the limit). Output is stdout and stderr together. */
export function runGroup(
  argv: string[],
  o: { limit: number; env: NodeJS.ProcessEnv; cwd?: string },
): Promise<GroupResult> {
  if (stopping) return Promise.resolve({ exit: 143, out: 'stopped before it started\n', timedOut: false })
  return new Promise((resolve) => {
    const child = spawn('perl', [GROUP_RUN, String(o.limit), ...argv], {
      cwd: o.cwd,
      env: { ...o.env, WEB_LIMIT_NAME: 'red-triage rerun limit' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    const take = (b: Buffer) => {
      if (out.length < KEEP) out += b.toString('utf8')
    }
    child.stdout.on('data', take)
    child.stderr.on('data', take)
    active.add(child)
    const end = (exit: number) => {
      active.delete(child)
      resolve({ exit, out, timedOut: exit === 142 })
    }
    child.on('error', (e) => {
      out += `${e.message}\n`
      end(127)
    })
    child.on('close', (code, sig) =>
      end(code ?? (sig ? 128 + (({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as Record<string, number>)[sig] ?? 9) : 1)),
    )
  })
}

/**
 * The load for a loaded rerun: `bash <burn> --cores N --seconds S -- sleep S` as a process of its own, beside the rerun and never around
 * it (a wrapper would cut the rerun's own stop short). `stop()` ends it (TERM, which cpu-burn.sh answers by stopping its burners; KILL
 * after `killAfter` ms) and says `lost` when it had ended on its own before: it refused or failed, so the rerun ran with no load. A stop
 * of the whole run ends it too.
 */
export function startBurner(
  burn: string,
  cores: number,
  seconds: number,
  env: NodeJS.ProcessEnv,
  killAfter = 8000,
): { stop: () => Promise<{ lost?: string }> } {
  const child = spawn(
    'bash',
    [burn, '--cores', String(cores), '--seconds', String(seconds), '--', 'sleep', String(seconds)],
    { env, stdio: 'ignore' },
  )
  let ended = false
  let code: number | null = null
  const done = new Promise<void>((res) => {
    const end = () => {
      ended = true
      active.delete(child)
      res()
    }
    child.on('error', () => {
      code = 127
      end()
    })
    child.on('close', (c) => {
      code = c
      end()
    })
  })
  active.add(child)
  return {
    stop: async () => {
      const early = ended
      if (!ended) {
        child.kill('SIGTERM')
        const k = setTimeout(() => child.kill('SIGKILL'), killAfter)
        await done
        clearTimeout(k)
      }
      // ended by itself, or (it was quicker than us) with a code of its own: not our TERM (143) or KILL (no code)
      const own = early || (code !== null && code !== 143)
      return own ? { lost: `the burner ended on its own${code === null ? '' : ` (exit ${code})`}` } : {}
    },
  }
}

const sameFile = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
const RAN = /\d+ (?:passed|failed|flaky|skipped)|Test Files|Ran \d+ tests?|^\(pass\)|^\s*[✓✔]/m

/**
 * One rerun of a file, read for one failure of it: the same test failing again is a fail (with its error); the process ending 0, or ending
 * with other tests failing, is a pass; stopped at the limit, or ending with no test run at all (no tests found, a crash at start), is no
 * verdict. A test that failed is told by its project, file and name, not its line.
 */
export function judgeRun(f: Failure, out: string, exit: number, timedOut: boolean): RunResult {
  const hit = parseFailures(out).find(
    (p) => p.runner === f.runner && p.project === f.project && p.name === f.name && sameFile(p.path, f.path),
  )
  if (hit) return { outcome: 'fail', firstError: hit.firstError, error: hit.error }
  const text = out.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '')
  if (timedOut) return { outcome: 'none', timedOut: true, error: text.trim().split('\n').slice(-1)[0] ?? '' }
  if (exit === 0 || RAN.test(text)) return { outcome: 'pass' }
  return {
    outcome: 'none',
    timedOut: false,
    error:
      text
        .trim()
        .split('\n')
        .find((l) => l.trim() !== '') ?? `exit ${exit} with no output`,
  }
}

const PW_PACKAGES = ['apps/web', 'e2e', 'apps/relay', 'packages/protocol']
/**
 * Playwright failures whose log named no package folder get the first package that has the file; a Vitest file named without its folder
 * gets the one path `find` knows it by. `exists` takes a path from the repository's top.
 */
export function resolveDirs(
  fs: Failure[],
  exists: (p: string) => boolean,
  find?: (name: string) => string[],
): Failure[] {
  return fs.map((f) => {
    if (f.runner === 'playwright' && f.dir === '') {
      const d = PW_PACKAGES.find((x) => exists(`${x}/${f.path}`))
      return d ? { ...f, dir: d, path: `${d}/${f.path}` } : f
    }
    if (f.runner === 'vitest' && f.path && !exists(f.path) && find) {
      const c = find(f.path)
      return c.length === 1 ? { ...f, path: c[0] } : f
    }
    return f
  })
}

export interface FileGroup {
  runner: Failure['runner']
  dir: string
  path: string
  projects: string[]
  failures: Failure[]
}
/** The failing tests as the files to rerun: each file once, with the projects its failures ran in. */
export function groupFiles(fs: Failure[]): FileGroup[] {
  const by = new Map<string, FileGroup>()
  for (const f of fs) {
    const k = `${f.runner}\u0000${f.dir}\u0000${f.path}`
    const g = by.get(k) ?? { runner: f.runner, dir: f.dir, path: f.path, projects: [], failures: [] }
    if (f.project && !g.projects.includes(f.project)) g.projects.push(f.project)
    g.failures.push(f)
    by.set(k, g)
  }
  return [...by.values()]
}

export interface RerunContext {
  /** the throwaway checkout */
  root: string
  /** a scratch folder of ours (the bun file list) */
  scratch: string
  /** a number for this run, so two groups never share a file list */
  seq: number
  workers: number
}
/** The command and folder that run one group's file once. Never a swift one (see the caller). */
export function rerunCommand(
  g: FileGroup,
  c: RerunContext,
  write: (path: string, text: string) => void,
): { argv: string[]; cwd: string } {
  if (g.runner === 'playwright') {
    const cwd = join(c.root, g.dir)
    const file = g.dir ? relative(g.dir, g.path) : g.path
    return {
      argv: [
        'pnpm',
        'exec',
        'playwright',
        'test',
        file,
        `--workers=${c.workers}`,
        ...g.projects.map((p) => `--project=${p}`),
      ],
      cwd,
    }
  }
  if (g.runner === 'bun') {
    const list = join(c.scratch, `bun-files-${c.seq}`)
    write(list, `${relative('apps/bridge', g.path)}\n`)
    return { argv: ['bun', 'run', 'apps/bridge/scripts/test-parallel.ts', '--jobs', '1', '--files', list], cwd: c.root }
  }
  return {
    argv: [
      'pnpm',
      'exec',
      'vitest',
      'run',
      '--retry=0',
      `--maxWorkers=${c.workers}`,
      ...g.projects.map((p) => `--project=${p}`),
      g.path,
    ],
    cwd: c.root,
  }
}

/**
 * Rerun every file `runs` times alone, then `runs` times under load (`once` makes one rerun), and judge each failure from the counts.
 * No new rerun starts once `budget` seconds have passed since `since` (the start of the hold: the setup counts; said in the notes), and none after a stop; Swift failures are named and left unrerun. `cannot`
 * gives a reason a file cannot be rerun, or nothing.
 */
export async function rerunAll(
  failures: Failure[],
  o: { runs: number; budget: number; since?: number },
  once: (g: FileGroup, phase: 'alone' | 'loaded') => Promise<GroupResult>,
  now: () => number,
  cannot: (g: FileGroup) => string | undefined = () => undefined,
  stopped: () => boolean = stopRequested,
): Promise<{ items: ReportItem[]; notes: string[] }> {
  const notes: string[] = []
  const lost = new Set<string>()
  const evidence = new Map<Failure, Evidence>()
  for (const f of failures) {
    const skipped =
      f.runner === 'swift'
        ? 'not rerun (Swift tests need the simulator or the desktop build lock; read the log)'
        : 'not rerun (the time budget ran out first)'
    evidence.set(f, { alone: [], loaded: [], skipped })
  }
  const t0 = o.since ?? now()
  for (const g of groupFiles(failures.filter((f) => f.runner !== 'swift'))) {
    const why = cannot(g)
    if (why) {
      for (const f of g.failures) (evidence.get(f) as Evidence).skipped = why
      continue
    }
    let cut = false
    for (const phase of ['alone', 'loaded'] as const) {
      for (let i = 0; i < o.runs && !cut; i++) {
        if (stopped()) return { items: [], notes }
        if ((now() - t0) / 1000 > o.budget) {
          cut = true
          notes.push(`Stopped at the ${o.budget} s time budget: ${g.path} has fewer reruns than asked.`)
          break
        }
        const r = await once(g, phase)
        if (stopped()) return { items: [], notes } // a rerun that was stopped says nothing about the test
        if (r.loadLost) {
          // it ran with no load: no result, never a loaded one
          const key = `${g.path}\u0000${r.loadLost}`
          if (!lost.has(key)) {
            lost.add(key)
            notes.push(
              `The load did not run for some loaded reruns of ${g.path} (${r.loadLost}); they count as no result.`,
            )
          }
          for (const f of g.failures)
            (evidence.get(f) as Evidence)[phase].push({ outcome: 'none', timedOut: false, error: r.loadLost })
          continue
        }
        for (const f of g.failures) (evidence.get(f) as Evidence)[phase].push(judgeRun(f, r.out, r.exit, r.timedOut))
      }
    }
  }
  return {
    items: failures.map((failure) => ({
      failure,
      evidence: evidence.get(failure) as Evidence,
      verdict: judge(failure, evidence.get(failure) as Evidence),
    })),
    notes,
  }
}
