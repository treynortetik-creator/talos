// scripts/red-triage.ts: when a local-ci job on main goes red, rerun its failing test files alone and under load, label each failure
// TEST / RUNNER / APP-likely, and say so in plain words: on stdout and as one message for the lead.
//
//   node scripts/red-triage.ts <sha> <job> [--runs N] [--timeout S] [--budget S] [--dry-run] [--parse-only]
//   node scripts/red-triage.ts --log <path to <sha7>-<job>.log> [same options]
//   node scripts/red-triage.ts --gate-log <path to a scripts/gate.sh log> [<sha>] [same options]
//
//   --runs N       reruns of each file alone, and again under load (default 5)       --timeout S  one rerun's limit, 10-570 s (300)
//   --budget S     no new rerun after this many seconds from the start of the hold, setup included, 60-7200 (1800)
//   --gate-log     the log is a gate's (the output of scripts/gate.sh, any file name); --log finds one by its "gate:" lines too. The sha is the one
//                  the log names ("recorded for CI: ... at <sha7>"), or the one given after the path; the job is called gate
//   --dry-run      print the report; post nothing
//   --parse-only   read the log and label from its error text; rerun nothing, take no lock
//
// READ-ONLY toward CI. It reads <cache>/logs/<sha7>-<job>.log and .notrun and never writes a commit status, a green or red stamp,
// origin/green, a flake row (flakes.tsv) or a job's verdict file; it does not call GitHub. The only file it makes outside its own
// scratch checkout is the message, <cache>/alerts/<time>-<sha7>-triage.txt, which a session on this Mac passes on to the lead
// (scripts/ci-alerts.sh watch / ack, and scripts/lead-inbox.sh flush keeps it on the lead's inbox): the same path CI's own alerts take.
// Reruns hold the machine's heavy lock (scripts/heavy-lock.sh run), the lock the gate and cpu-burn.sh hold, so they never run beside a
// CI job or a gate; the load is scripts/cpu-burn.sh. They run in a throwaway checkout of the sha (a git worktree), never in anyone's.
// The longest hold is the setup (pnpm install 600 s, build 900 s) or --budget, whichever is more, plus one --timeout; a stop (INT, TERM, HUP)
// ends the reruns at once, stops the one running, removes the checkout and posts nothing. Run inside a heavy-lock holder it refuses (it would
// burn beside CI). Playwright, bun and Vitest failures are rerun; Swift ones are named and left unrerun. Exit: 0 report made, 1 log or post trouble, 64 usage, 65 refused (inside a holder, or --locked by hand), 143 stopped.
//
// Knobs for tests: RED_TRIAGE_LOCK, RED_TRIAGE_BURN (another heavy-lock.sh, cpu-burn.sh), RED_TRIAGE_RUNNER (a command run as
// `<runner> <alone|loaded> <kind> <dir> <path> [project...]` in place of the real rerun: no checkout, no install), RED_TRIAGE_REPO.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism, homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Checkout, prepareCheckout } from './red-triage-checkout.ts'
import { notRun, postAlert, runnerCiWorkers } from './red-triage-io.ts'
import { type Evidence, formatReport, judge, type ReportItem } from './red-triage-label.ts'
import { type Failure, gateRefusal, gateSha, looksLikeGate, parseFailures } from './red-triage-parse.ts'
import {
  burnCores,
  ciWorkers,
  type FileGroup,
  type GroupResult,
  HERE,
  requestStop,
  rerunAll,
  rerunCommand,
  resolveDirs,
  runGroup,
  startBurner,
  stopRequested,
} from './red-triage-run.ts'

/** The exit of a refusal: run inside a holder, or --locked outside one. */
const REFUSED = 65
const SELF = fileURLToPath(import.meta.url)
const REPO = resolve(process.env.RED_TRIAGE_REPO ?? join(dirname(SELF), '..'))
const CACHE = process.env.TALOS_CI_CACHE ?? join(homedir(), '.cache', 'talos-ci')
const LOCK = process.env.RED_TRIAGE_LOCK ?? join(HERE, 'heavy-lock.sh')
const BURN = process.env.RED_TRIAGE_BURN ?? join(HERE, 'cpu-burn.sh')
const FAKE = process.env.RED_TRIAGE_RUNNER

interface Opts {
  sha?: string
  job?: string
  log?: string
  /** the log is a gate's: its job is "gate", and its sha may be in the log */
  gate: boolean
  runs: number
  timeout: number
  budget: number
  dryRun: boolean
  parseOnly: boolean
  locked: boolean
}
const usage = (why: string): never => {
  process.stderr.write(
    `red-triage: ${why}\nusage: node scripts/red-triage.ts <sha> <job> | --log <path> | --gate-log <path> [<sha>] [--runs N] [--timeout S] [--budget S] [--dry-run] [--parse-only]\n`,
  )
  process.exit(64)
}
function number(v: string | undefined, name: string, lo: number, hi: number): number {
  const n = Number(v)
  if (v === undefined || !/^\d+$/.test(v) || n < lo || n > hi)
    usage(`${name} must be a whole number from ${lo} to ${hi}`)
  return n
}
function isGateFile(path: string): boolean {
  try {
    return looksLikeGate(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
}
function parseArgs(argv: string[]): Opts {
  const o: Opts = { gate: false, runs: 5, timeout: 300, budget: 1800, dryRun: false, parseOnly: false, locked: false }
  const pos: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--runs') o.runs = number(argv[++i], '--runs', 1, 20)
    else if (a === '--timeout') o.timeout = number(argv[++i], '--timeout', 10, 570)
    else if (a === '--budget') o.budget = number(argv[++i], '--budget', 60, 7200)
    else if (a === '--log') o.log = argv[++i] ?? usage('--log needs a path')
    else if (a === '--gate-log') {
      o.log = argv[++i] ?? usage('--gate-log needs a path')
      o.gate = true
    } else if (a === '--dry-run') o.dryRun = true
    else if (a === '--parse-only') o.parseOnly = true
    else if (a === '--locked') o.locked = true
    else if (a.startsWith('-')) usage(`unknown option ${a}`)
    else pos.push(a)
  }
  if (o.log) {
    const m = basename(o.log).match(/^([0-9a-f]{7,40})-([a-z0-9-]+)(?:\.[0-9T-]+)?\.log$/)
    // a log that is not named like a CI job's, but has the gate's own lines, is a gate's
    if (!o.gate && !m && isGateFile(o.log)) o.gate = true
    if (o.gate) {
      if (pos.length > 1) usage('--gate-log takes the path and at most one sha')
      if (pos[0] !== undefined && !/^[0-9a-f]{7,40}$/.test(pos[0])) usage('the sha must be 7 to 40 hex digits')
      o.sha = pos[0]
      o.job = 'gate'
      return o
    }
    if (pos.length > 0) usage('give a sha and a job, or --log, not both')
    if (!m) usage('--log must be named <sha>-<job>.log (a scripts/gate.sh log: --gate-log)')
    o.sha = m?.[1]
    o.job = m?.[2]
  } else {
    if (pos.length !== 2) usage('give a sha and a job')
    if (!/^[0-9a-f]{7,40}$/.test(pos[0])) usage('the sha must be 7 to 40 hex digits')
    if (!/^[a-z0-9-]+$/.test(pos[1])) usage('the job is a name such as browser or check')
    ;[o.sha, o.job] = pos
  }
  return o
}

const git = (cwd: string, ...a: string[]) =>
  spawnSync('git', a, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

/** The workers the reruns' own tools get under load: CI's own count, from the runner's .env while the owner's window is on. */
const workersNow = () => ciWorkers(availableParallelism(), process.env.CI_WORKERS ?? runnerCiWorkers(homedir()))
/** Burners for the load, the one number the run and the report both use. */
const burnersNow = () =>
  Number(process.env.RED_TRIAGE_BURN_CORES) ||
  burnCores(availableParallelism(), runnerCiWorkers(homedir()) !== undefined)

/** Re-run this command holding the heavy lock; 75 is the lock not had in time. */
function underLock(args: string[]): Promise<number> {
  return new Promise((res) => {
    const env = {
      ...process.env,
      HEAVY_LOCK_TIMEOUT: process.env.HEAVY_LOCK_TIMEOUT ?? process.env.RED_TRIAGE_LOCK_WAIT ?? '1800',
    }
    const child = spawn('bash', [LOCK, 'run', 'red-triage', '--', process.execPath, SELF, ...args, '--locked'], {
      env,
      stdio: 'inherit',
    })
    const fwd = (s: NodeJS.Signals) => () => child.kill(s)
    const hs = (['SIGINT', 'SIGTERM', 'SIGHUP'] as const).map((s) => [s, fwd(s)] as const)
    for (const [s, h] of hs) process.on(s, h)
    child.on('close', (code, sig) => {
      for (const [s, h] of hs) process.off(s, h)
      res(code ?? (sig === 'SIGINT' ? 130 : 143))
    })
  })
}

/** Rerun every file alone, then under load; the evidence of each failure. */
function rerun(failures: Failure[], o: Opts, since: number, co?: Checkout) {
  let seq = 0
  const burners = burnersNow()
  // under load: the burners run beside the rerun (a process of their own, in the same heavy-lock hold), stopped when the rerun ends
  const loaded = async (phase: 'alone' | 'loaded', env: NodeJS.ProcessEnv, run: () => Promise<GroupResult>) => {
    if (phase === 'alone' || stopRequested()) return run()
    const burner = startBurner(BURN, burners, Math.min(600, o.timeout + 30), env)
    let r: GroupResult
    try {
      r = await run()
    } catch (e) {
      await burner.stop()
      throw e
    }
    const { lost } = await burner.stop()
    return lost && !stopRequested() ? { ...r, loadLost: lost } : r
  }
  const once = (g: FileGroup, phase: 'alone' | 'loaded'): Promise<GroupResult> => {
    if (!co)
      return loaded(phase, process.env, () =>
        runGroup([FAKE as string, phase, g.runner, g.dir, g.path, ...g.projects], {
          limit: o.timeout,
          env: process.env,
        }),
      )
    const { argv, cwd } = rerunCommand(
      g,
      { root: co.root, scratch: co.scratch, seq: seq++, workers: phase === 'alone' ? 1 : workersNow() },
      (f, t) => writeFileSync(f, t),
    )
    return loaded(phase, co.env, () => runGroup(argv, { limit: o.timeout, env: co.env, cwd }))
  }
  const cannot = (g: FileGroup) =>
    co && g.runner === 'playwright' && !g.dir
      ? 'not rerun (the log did not say which package the Playwright file is in, and no package has it)'
      : undefined
  return rerunAll(failures, { runs: o.runs, budget: o.budget, since }, once, Date.now, cannot)
}
const unrun = (failures: Failure[], skipped: string): ReportItem[] =>
  failures.map((failure) => {
    const evidence: Evidence = { alone: [], loaded: [], skipped }
    return { failure, evidence, verdict: judge(failure, evidence) }
  })

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  const o = parseArgs(argv)
  const job = o.job as string
  const logPath = o.log ?? join(CACHE, 'logs', `${(o.sha as string).slice(0, 7)}-${job}.log`)
  if (!existsSync(logPath)) {
    process.stderr.write(`red-triage: no log at ${logPath}\n`)
    return 1
  }
  const text = readFileSync(logPath, 'utf8')
  const notes: string[] = []
  if (o.gate) {
    o.sha ??= gateSha(text)
    if (!o.sha) return usage('the gate log names no commit: give its sha after the path')
    const refused = gateRefusal(text)
    if (refused) notes.push(`The gate stopped at: ${refused}.`)
  }
  const sha7 = (o.sha as string).slice(0, 7)
  const parsed = parseFailures(text)
  const rerunnable = parsed.some((f) => f.runner !== 'swift')
  // a gate log has no .notrun file beside it (and its name is not a CI job's, so the path below would be the log itself)
  const notrun = o.gate ? [] : notRun(logPath.replace(/(\.[0-9T-]+)?\.log$/, '.notrun'))
  let skipped = o.parseOnly ? 'not rerun (--parse-only)' : 'not rerun'

  const held = () => spawnSync('bash', [LOCK, 'held'], { stdio: 'ignore' }).status === 0
  if (o.locked && !o.parseOnly && rerunnable && !held()) {
    // --locked is only what the lock's own child is given; run by hand it would skip the lock
    process.stderr.write("red-triage: refused: --locked is for the heavy lock's own child, not for a shell\n")
    return REFUSED
  }
  if (!o.parseOnly && rerunnable && !o.locked) {
    // already inside a holder (a gate, a CI job): the burners would run beside it
    if (held()) {
      process.stderr.write(
        'red-triage: refused: already inside a heavy-lock holder (a gate or a CI job); run it from a shell of your own\n',
      )
      return REFUSED
    }
    const t0 = Date.now()
    const code = await underLock(argv)
    if (code !== 75) return code
    skipped = 'not rerun (the heavy lock was busy; nothing rerun)'
    notes.push(
      `The heavy lock was not free after ${Math.round((Date.now() - t0) / 1000)} s, so nothing was rerun; labels come from the log's error text alone.`,
    )
    o.parseOnly = true
  }

  // from here on (the lock held, or nothing to rerun): a stop ends the reruns, stops the one running and removes the checkout
  const since = Date.now()
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, requestStop)
  let co: Checkout | undefined
  let failures = parsed
  try {
    if (!o.parseOnly && rerunnable) {
      if (FAKE) failures = resolveDirs(parsed, () => false)
      else {
        const full = git(REPO, 'rev-parse', '--verify', '--quiet', `${o.sha}^{commit}`)
        if (full.status !== 0) skipped = `not rerun (${sha7} is not in this repository: fetch it first)`
        else {
          const prep = await prepareCheckout({
            repo: REPO,
            cache: CACHE,
            here: HERE,
            sha: full.stdout.trim(),
            sha7,
            tmpBase: tmpdir(),
            env: process.env,
          })
          if (prep.why) skipped = `not rerun (${prep.why})`
          co = prep.checkout
          if (co) {
            const root = co.root
            failures = resolveDirs(
              parsed,
              (p) => existsSync(join(root, p)),
              (name) => git(root, 'ls-files', `*${name}`).stdout.split('\n').filter(Boolean),
            )
          }
        }
      }
    }
    const live = !stopRequested() && !o.parseOnly && rerunnable && (FAKE !== undefined || co !== undefined)
    const result = live ? await rerun(failures, o, since, co) : { items: unrun(failures, skipped), notes: [] }
    if (stopRequested()) return 143
    const text = formatReport({
      sha7,
      job,
      runs: o.runs,
      burners: burnersNow(),
      items: result.items,
      notes: [...notes, ...result.notes],
      notrun,
    })
    process.stdout.write(text)
    if (o.dryRun) return 0
    try {
      process.stderr.write(
        `red-triage: posted ${postAlert(join(CACHE, 'alerts'), text, sha7, Math.floor(Date.now() / 1000))}\n`,
      )
    } catch (e) {
      process.stderr.write(`red-triage: could not write the message: ${(e as Error).message}\n`)
      return 1
    }
    return 0
  } finally {
    co?.cleanup()
  }
}

process.exitCode = await main()
