// The production Chronos adapter (docs/SCHEDULES.md S3.1). It spawns `chronos api <verb>` with an argv array (never a
// shell), JSON on stdin and stdout, under the S2.4 timeout; it never reads or writes Chronos's files; there is no schedule
// maths in it. Output is parsed with the protocol's CHRONOS_API schemas: a snapshot row by row (one broken record is one
// `unreadable` entry plus an issue, never a dead list), anything else failing the schema is an AdapterError that the
// service turns into a `registry_unreadable` health issue carrying the zod path.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  type ApplyResult,
  CHRONOS_API,
  type ChronosChangeT,
  type ChronosDetailT,
  type ChronosHealthT,
  type ChronosJobT,
  type ChronosSnapshotT,
  type ChronosVerb,
  type ClaimResult,
  changeTimesProblem,
  DETAIL_PROMPT_MAX_BYTES,
  type DueForSession,
  type HealthIssueT,
  MAX_SCHEDULES_PER_SNAPSHOT,
  parseChronosDue,
  parseChronosOrphans,
  parseChronosSnapshot,
  type SchedulePreviewT,
  type SchedulerAdapter,
  type SchedulerHealthT,
  type ScheduleSnapshotT,
  type ScheduleT,
  type SessionPromptResult,
  scheduleFromChronos,
  type ValidateResult,
} from '@talos-app/protocol'
import { stillRunning, waitChild } from '../child-wait.ts'
import { killWhileLive } from '../heartbeat/leftovers.ts'
import { say } from '../owner-words.ts'
import { ownerHost } from '../platform.ts'
import { appPythonLaunch } from '../talos-python.ts'
import { identityEnv } from './chronos-identity.ts'
import { doctorCommand, noteChronos, withTalosAppPath } from './doctor-command.ts'
import { ISSUES, NAMES_JOBS, TIMER_NOT_BACK, TIMER_OUT } from './health-issues.ts'
import { cannotRunText, heldJobsText, listIds, unreadableText } from './health-text.ts'
import { headlessOffMac } from './off-mac.ts'
import { loadTick, restartTick, startLook, type ToolRun } from './restart-tick.ts'
import {
  behindIssue,
  type CopyEnv,
  putTimerBack,
  type RefreshRun,
  STILL_UPDATING,
  schedulerCopy,
  starterGone,
  timerOut,
  timerOutAgeS,
  type UpdateResult,
  updatePending,
  updateRunning,
  updateScheduler,
} from './scheduler-copy.ts'
import { chronosRefusal, testRootOf } from './test-root.ts'

export class AdapterError extends Error {
  constructor(
    readonly kind: 'timeout' | 'parse' | 'spawn' | 'exit',
    message: string,
    /** The first failing zod path, for `registry_unreadable`. */
    readonly path?: string,
  ) {
    super(message)
  }
}

/** The job revision the bridge exposes: Chronos's own, folded with the result thread when one is set (the sidecar holds it). */
export function exposedEtag(raw: string, thread: string | null): string {
  if (thread === null) return raw
  return `sha256:${createHash('sha256').update(`${raw}\0thread:${thread}`).digest('hex')}`
}

/** What the adapter needs from Talos's own sidecar to fill the Talos-only fields of a row (S3.5, N6). */
export type AdapterMeta = {
  threadOf(id: string): string | null
  /** Job memory is on for this job (the sidecar's word). */
  memoryOf?(id: string): boolean
  /** Age in seconds of the sidecar's offer for (id, ds), or null. */
  offerAgeS(id: string, ds: string): number | null
}

export type ChronosAdapterOptions = {
  /** Absolute path to the `chronos` CLI (or a wrapper script). */
  bin: string
  /** CHRONOS_CONFIG. */
  config?: string | undefined
  /** A test harness's folder (TALOS_TEST_ROOT): with one set, a Chronos whose program, HOME or config is outside it is refused. */
  testRoot?: string | undefined
  /** S2.4: an adapter call is killed after this long. */
  timeoutMs: number
  /** CHRONOS_NOW (test builds only; the service refuses it in production). */
  chronosNow?: (() => string | undefined) | undefined
  /** Environment the child gets (no more than this plus Chronos's own variables). */
  env?: { path?: string; home?: string } | undefined
  /** Where the identity variables come from (chronos-identity.ts). Absent: this process's environment; a test passes its own. */
  inherit?: Record<string, string | undefined> | undefined
  meta?: AdapterMeta
  hostLabel?: string
  /**
   * The owner's computer, for what Chronos can run there (headlessOffMac). Absent: `ownerHost()`. The testkit contract pins
   * 'mac', since its expectations are the Mac's whatever machine runs it.
   */
  ownerHost?: 'mac' | 'windows' | 'linux'
  /** Clock for the single-flight window (the bridge's injected clock). */
  now?: () => number
  /** One line to the bridge's log (a killed call whose leftovers were not confirmed gone). */
  log?: ((line: string) => void) | undefined
  /** Told about every call that timed out or came back unreadable. */
  onProblem?: (e: AdapterError) => void
  /** The program runner behind Restart scheduler (launchctl, systemctl). Absent: the real ones; a test passes its own. */
  runTool?: ToolRun
  /** The checkout and variables the scheduler's version is judged by, and the run of its update script. Absent: the real ones. */
  copy?: { repo?: string; raw?: Record<string, string | undefined>; run?: RefreshRun }
}

const SINGLE_FLIGHT_MS = 2000
/** Chronos's probe_timeout_s default (120 s) plus its own 5 s margin and ours. */
const PROBE_DEADLINE_MS = 135_000
const DEFAULT_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

type Err = { code: string; message: string; fields: Array<{ path: string; message: string }> }
const errOf = (x: unknown): Err | null => {
  const e = (x as { error?: Err } | null)?.error
  return e && typeof e.code === 'string' ? e : null
}
const mapCode = (c: string) => (c === 'not_found' ? 'schedule_not_found' : c)

/** The beat is older than two tick intervals (5 min) plus a minute. */
const TICK_STALE_S = 2 * 300 + 60
/** The scheduler's tick has beaten within TICK_STALE_S (null: it never has). */
export const tickBeating = (ageS: number | null): boolean => ageS !== null && ageS <= TICK_STALE_S

export function issueFor(
  code: HealthIssueT['code'],
  since: string,
  scheduleId: string | null,
  text?: string,
): HealthIssueT {
  const [severity, t, fix] = ISSUES[code] ?? ['warn', code, null]
  const doctor = doctorCommand(ownerHost() === 'mac' ? 'mac' : 'linux')
  return {
    code,
    severity,
    text: (text ?? t).slice(0, 200),
    fix: fix ? withTalosAppPath(fix.replaceAll('{doctor}', doctor)) : null,
    schedule_id: scheduleId,
    since,
  }
}

/** health.state from the issues (S7.2 table). */
export function healthState(issues: HealthIssueT[], pausedAll: boolean): SchedulerHealthT['state'] {
  if (issues.some((i) => i.severity === 'error')) return 'stuck'
  if (pausedAll) return 'paused'
  if (issues.some((i) => i.severity === 'warn')) return 'degraded'
  return 'ok'
}

/** Where Python keeps Chronos's compiled bytecode: in the owner's home, which only the owner can write. */
export function chronosPycache(home = homedir()): string {
  return join(home, '.cache', 'talos', 'chronos-pycache')
}

/** Takes the zone `inZone` added out of a validate answer: a card and the app know a one-time `at` only as local time. */
function dropZone(out: unknown) {
  const n = (out as { normalized?: { draft?: { when?: object }; set?: { when?: object } } } | null)?.normalized
  const when = (n?.draft ?? n?.set)?.when as { zone?: unknown } | undefined
  if (when) delete when.zone
}

export class ChronosAdapter implements SchedulerAdapter {
  readonly id = 'chronos'
  private snap: { at: number; p: Promise<ScheduleSnapshotT> } | null = null
  private children = new Set<ReturnType<typeof spawn>>()
  private sweeps = new Set<Promise<void>>()
  private version: string | null = null
  private features: string[] = []
  /** Lists Chronos printed with an item we could not read (due, orphans): shown as a health issue until they read clean. */
  private unreadableLists = new Map<string, string[]>()
  private paths: string[] = []
  private ds = new Map<string, string>()
  private misses = new Map<string, { ds: string; quiet: boolean }>()
  unsent: ChronosSnapshotT['unsent']

  constructor(private readonly o: ChronosAdapterOptions) {}

  /** Makes the fix texts name this adapter's Chronos. Discovery calls it for the adapter it returns, never for a probe. */
  noteForFixTexts() {
    noteChronos(this.o.bin, this.o.config)
  }

  private clock() {
    return (this.o.now ?? Date.now)()
  }

  /** Drops the single-flight cache (after any write, and when the bridge sees a file change). */
  invalidate() {
    this.snap = null
  }

  // ---- the process boundary ------------------------------------------------------------------------------------

  /**
   * No TZ, whatever bridge.env or the bridge's own environment says: Chronos names a slot by the wall clock of the process that
   * asks, and the tick, which launchd starts without one, uses the Mac's zone. With another zone here the app would see and
   * claim slots that the tick knows by another name, or not at all.
   */
  private env(): Record<string, string> {
    const e: Record<string, string> = {
      PATH: this.o.env?.path || DEFAULT_PATH,
      LANG: 'en_US.UTF-8',
      // Compiled bytecode goes to the owner's own cache, never next to the vendored copy (which a run must not dirty).
      // Not PYTHONDONTWRITEBYTECODE: that recompiles Chronos on every call, ~110 ms each on a Mac, and the bridge calls it
      // every minute. Not a shared /tmp folder either: another account could plant a .pyc there that this one would run.
      PYTHONPYCACHEPREFIX: chronosPycache(this.o.env?.home),
    }
    Object.assign(e, identityEnv(this.o.inherit ?? process.env))
    if (this.o.env?.home) e.HOME = this.o.env.home
    if (this.o.config) e.CHRONOS_CONFIG = this.o.config
    const now = this.o.chronosNow?.()
    if (now) e.CHRONOS_NOW = now
    return e
  }

  /**
   * Kills a child by PID (its own process group), never by name, and only while it has not exited: once it has, it is reaped,
   * and its number (and a group of that number) can be someone else's.
   */
  private kill(child: ReturnType<typeof spawn>) {
    if (!stillRunning(child)) return
    try {
      if (child.pid) {
        process.kill(-child.pid, 'SIGKILL')
        // one signal misses a child that is mid-fork: look at the group again and end what joined it (bounded; shutdown waits for it through sweepsDone)
        const sweep = killWhileLive(
          { pid: child.pid, pgid: child.pid, sid: child.pid },
          {},
          this.o.log ? { log: this.o.log } : {},
        ).then(() => {})
        this.sweeps.add(sweep)
        void sweep.finally(() => this.sweeps.delete(sweep))
      }
    } catch {
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
    }
  }

  /** Resolves when the looks after every kill so far are over (each is bounded by killWhileLive's own deadline). */
  sweepsDone(): Promise<void> {
    return Promise.all([...this.sweeps]).then(() => {})
  }

  /** Shutdown: every call still in flight is killed (by PID) and rejects. */
  close() {
    for (const c of this.children) this.kill(c)
    this.children.clear()
  }

  /** `chronos api <args>` with `stdin` as JSON. Resolves with the parsed JSON, whatever its exit code. */
  raw(args: string[], stdin?: unknown, timeoutMs = this.o.timeoutMs, quiet = false): Promise<unknown> {
    // Every verb the bridge runs, `due` (which writes Chronos's own beat) and `session-beat` included, passes here. A test
    // harness (TALOS_TEST_ROOT) allows only a Chronos under its own folder: anything else is refused before it is started.
    const root = this.o.testRoot ?? testRootOf(undefined)
    const refusal =
      root !== undefined ? chronosRefusal(this.o.bin, root, { home: this.o.env?.home, config: this.o.config }) : null
    if (refusal) return Promise.reject(new AdapterError('spawn', `refused in a test: ${refusal}`))
    return new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>
      try {
        const run = appPythonLaunch(this.o.bin, ['api', ...args], this.env(), this.o.inherit ?? process.env)
        child = spawn(run.cmd, run.args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: run.env,
          detached: true,
        })
      } catch (e) {
        return reject(new AdapterError('spawn', `could not run ${this.o.bin}: ${(e as Error).message}`))
      }
      this.children.add(child)
      let out = ''
      let errText = ''
      // setEncoding, not toString on each piece: a pipe cuts at any byte, and half a letter on its own reads as U+FFFD
      child.stdout?.setEncoding('utf8').on('data', (d: string) => {
        out += d
      })
      child.stderr?.setEncoding('utf8').on('data', (d: string) => {
        errText += d
      })
      let spawnError = ''
      child.on('error', (e) => {
        spawnError ||= e.message
      })
      // The first of close, or exit plus a short grace for the output (a grandchild may hold the pipe open), or the timeout.
      void waitChild(child, { deadlineMs: timeoutMs }).then((end) => {
        this.children.delete(child)
        if (end.how === 'deadline') this.kill(child) // still running: kill() checks
        child.stdout?.destroy()
        child.stderr?.destroy()
        if (end.how === 'error') return reject(new AdapterError('spawn', `could not run ${this.o.bin}: ${spawnError}`))
        if (end.how === 'deadline') {
          const e = new AdapterError(
            'timeout',
            `chronos api ${args[0]} did not answer within ${Math.round(timeoutMs / 1000)} s`,
          )
          if (!quiet) this.o.onProblem?.(e)
          return reject(e)
        }
        try {
          resolve(JSON.parse(out))
        } catch {
          const e = new AdapterError(
            'parse',
            `chronos api ${args[0]}: no JSON (exit ${end.code}): ${(errText || out).slice(0, 200)}`,
          )
          this.o.onProblem?.(e)
          reject(e)
        }
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(stdin === undefined ? '' : JSON.stringify(stdin))
    })
  }

  private async call<V extends ChronosVerb>(verb: V, args: string[], stdin?: unknown) {
    return this.parsed(verb, args, await this.raw(args, stdin))
  }

  /** `out` read with the schema for `verb`; a failure is reported (onProblem) and thrown with the first failing path. */
  private parsed<V extends ChronosVerb>(verb: V, args: string[], out: unknown) {
    const p = CHRONOS_API[verb].safeParse(out)
    if (!p.success) {
      const i = p.error.issues[0]
      const path = i?.path.join('.') || '(root)'
      const e = new AdapterError(
        'parse',
        `chronos api ${args[0]}: the answer does not parse at ${path}: ${i?.message ?? 'invalid'}`,
        path,
      )
      this.o.onProblem?.(e)
      throw e
    }
    return p.data as unknown
  }

  // ---- reads -------------------------------------------------------------------------------------------------

  async detect() {
    const v = (await this.call('version', ['version'])) as {
      api: number
      chronos: string
      session_runner: 'talos' | 'hook'
      features?: string[]
    }
    if (errOf(v)) return { installed: true, supported: false, reason: errOf(v)?.message ?? 'unsupported' }
    this.version = v.chronos
    this.features = v.features ?? []
    return {
      installed: true,
      supported: v.api === 1,
      version: v.chronos,
      api: v.api,
      sessionRunner: v.session_runner,
      features: this.features,
    }
  }

  /** Takes what a probe on the same binary just learned from `version`, instead of asking Chronos a second time. */
  adoptDetected(probe: ChronosAdapter): void {
    this.version = probe.version
    this.features = [...probe.features]
  }

  private beat: { ageS: number | null } | null = null
  snapshot(): Promise<ScheduleSnapshotT> {
    const now = this.clock()
    if (this.snap && now - this.snap.at < SINGLE_FLIGHT_MS) return this.snap.p
    const p = this.buildSnapshot()
    this.snap = { at: now, p }
    p.catch(() => {
      if (this.snap?.p === p) this.snap = null
    })
    return p
  }

  private async buildSnapshot(): Promise<ScheduleSnapshotT> {
    const out = await this.raw(['snapshot'])
    const failed = errOf(out)
    if (failed) throw new AdapterError('exit', `chronos api snapshot: ${failed.code}: ${failed.message}`)
    const p = parseChronosSnapshot(out)
    if (!p.ok) {
      const e = new AdapterError('parse', `chronos api snapshot: unreadable: ${p.message}`, p.message.split(':')[0])
      this.o.onProblem?.(e)
      throw e
    }
    this.paths = this.pathsFrom(p.head.jobs_file, p.head.state_dir)
    this.beat = { ageS: p.head.session_beat_age_s }
    this.ds.clear()
    this.misses = new Map(p.head.misses?.map((m) => [m.id, m]))
    this.unsent = p.head.unsent
    const schedules = p.jobs.map((j) => {
      this.ds.set(j.id, j.ds)
      return this.rowOf(j, p.head.session_beat_age_s)
    })
    const health = await this.healthFrom(p.head, schedules, p.unreadable)
    return {
      protocol: 1,
      health,
      schedules: schedules.slice(0, MAX_SCHEDULES_PER_SNAPSHOT),
      unreadable: p.unreadable.slice(0, MAX_SCHEDULES_PER_SNAPSHOT),
      as_of: p.head.as_of,
    }
  }

  /** A job as the app sees it: Chronos's fields plus the sidecar's, with the etag the app is given. */
  private rowOf(j: ChronosJobT, sessionBeatAgeS: number | null): ScheduleT {
    const meta = this.o.meta
    const row = scheduleFromChronos(j, {
      thread_id: (meta?.threadOf(j.id) ?? null) as ScheduleT['thread_id'],
      memory: meta?.memoryOf?.(j.id) === true,
      offerAgeS: meta?.offerAgeS(j.id, j.ds) ?? null,
      sessionBeatAgeS,
    })
    return { ...row, etag: exposedEtag(row.etag, meta?.threadOf(j.id) ?? null) }
  }

  async detail(id: string, _reportRunId: string | null) {
    const d = await this.call('detail', ['detail', id])
    if (errOf(d)) return null
    const x = d as ChronosDetailT
    await this.snapshot().catch(() => undefined) // the detail reply has no session heartbeat: the list's (fresh) one keeps both views agreeing
    const enc = new TextEncoder()
    let prompt = x.prompt
    while (enc.encode(prompt).length > DETAIL_PROMPT_MAX_BYTES) prompt = prompt.slice(0, -1024)
    this.ds.set(id, x.schedule.ds)
    return {
      detail: {
        schedule: this.rowOf(x.schedule, this.beat?.ageS ?? null),
        prompt,
        prompt_truncated: x.prompt_truncated || prompt !== x.prompt,
        guard: x.guard,
        ...(x.guard_truncated === undefined ? {} : { guard_truncated: x.guard_truncated }),
        next_runs: x.next_runs,
        runs: x.runs.slice(0, 10),
      },
      report: null,
      ...(x.triggers ? { triggers: x.triggers } : {}),
    }
  }

  /** The `ds` the last snapshot or detail reported for a job (its current day), without another spawn. */
  dayOf(id: string): string | undefined {
    return this.ds.get(id)
  }

  /** The job's latest miss in the last snapshot, today's or an earlier day's. `quiet`: Chronos knows nobody expected that run. */
  missOf(id: string): { ds: string; quiet: boolean } | undefined {
    return this.misses.get(id)
  }

  /**
   * Is the scheduler's own tick beating (it writes chronos.beat each run; the snapshot says how old it is)? A Mac never asks (launchd).
   * Off a Mac, a snapshot that can't be read, or no beat at all, is no.
   */
  private async tickAlive(): Promise<boolean> {
    return this.onMac() || tickBeating(await this.beatAge())
  }
  private async beatAge(): Promise<number | null> {
    try {
      const p = parseChronosSnapshot(await this.raw(['snapshot']))
      return p.ok ? p.head.tick_age_s : null
    } catch {
      return null
    }
  }
  /** The timer is not on this Mac, and nothing else of the owner's starts the tick: no beat lately, or none since the timer was taken out. */
  private isOff(ageS: number | null): boolean {
    if (!this.onMac() || !timerOut(this.copyEnv())) return false
    const out = timerOutAgeS(this.copyEnv())
    return !tickBeating(ageS) || (out !== undefined && (ageS ?? 0) >= out)
  }
  /** `talos-app schedules on`: are the schedules off because the timer is not on this Mac? */
  async schedulesOff(): Promise<boolean> {
    return this.isOff(await this.beatAge())
  }

  // ---- the one writer -------------------------------------------------------------------------------------------

  /**
   * The etag the bridge shows (and an edit carries) also covers the result thread, which only the sidecar holds. Chronos
   * compares its own revision: turn the carried one back into it, or refuse when the job (thread included) has moved on.
   */
  private async rawBase(
    change: ChronosChangeT,
  ): Promise<{ ok: true; change: ChronosChangeT } | { ok: false; result: ValidateResult }> {
    if (change.op !== 'update' && change.op !== 'delete') return { ok: true, change }
    const d = await this.call('detail', ['detail', change.id])
    // not readable here: leave it to Chronos, which answers its own not-found
    if (errOf(d)) return { ok: true, change }
    const raw = (d as ChronosDetailT).schedule.etag
    if (exposedEtag(raw, this.o.meta?.threadOf(change.id) ?? null) !== change.base_etag)
      return {
        ok: false,
        result: {
          ok: false,
          code: 'schedule_conflict',
          errors: [{ path: 'base_etag', message: 'The job changed after this change was drawn.' }],
        },
      }
    return { ok: true, change: { ...change, base_etag: raw } as ChronosChangeT }
  }

  /** `change` as Chronos is sent it when its one-time `at` is meant in `zone`. A Chronos from before `once_zone` would refuse the key. */
  private inZone(change: ChronosChangeT, zone: string | undefined): ChronosChangeT {
    const when = change.op === 'create' ? change.draft.when : change.op === 'update' ? change.set.when : undefined
    if (!zone || when?.type !== 'once' || !this.hasFeature('once_zone')) return change
    const zoned = { ...when, zone }
    return (
      change.op === 'create'
        ? { ...change, draft: { ...change.draft, when: zoned } }
        : { ...change, set: { ...(change as { set: object }).set, when: zoned } }
    ) as ChronosChangeT
  }

  async validate(change: ChronosChangeT, onceZone?: string): Promise<ValidateResult> {
    // Off a Mac there is no background timer yet (Chronos's Linux install loads nothing): a job that would run by itself in the
    // background would never run, so it is refused in words before Chronos is asked (Pantheon, Chronos on Linux)
    const background = headlessOffMac(change, this.o.ownerHost ?? ownerHost(), await this.tickAlive())
    if (background) return { ok: false, code: 'schedule_invalid', errors: [{ path: 'runner', message: background }] }
    // Talos's limits on fire times (15 minutes apart, 24 a day) are Chronos's own. The owner form and the agent
    // are held to it by the ScheduleChange schema; this is the same rule at the last door, so a change built any other way
    // is refused in words instead of being sent, or read back as an unreadable answer.
    const tooClose = changeTimesProblem(change)
    if (tooClose) return { ok: false, code: 'schedule_invalid', errors: [{ path: 'when.times', message: tooClose }] }
    const based = await this.rawBase(change)
    if (!based.ok) return based.result
    const carried = change
    change = based.change
    const out = await this.raw(['validate'], this.inZone(change, onceZone))
    if (onceZone) dropZone(out)
    const answerTooClose = changeTimesProblem((out as { normalized?: unknown } | null)?.normalized)
    if (answerTooClose && !errOf(out))
      return { ok: false, code: 'schedule_invalid', errors: [{ path: 'when.times', message: answerTooClose }] }
    const v = this.parsed('validate', ['validate'], out)
    const e = errOf(v)
    if (e) {
      const code =
        (['schedule_not_found', 'held', 'schedule_conflict'] as const).find((c) => c === mapCode(e.code)) ??
        'schedule_invalid'
      return { ok: false, code, errors: e.fields.length ? e.fields : [{ path: '', message: e.message }] }
    }
    const r = v as { normalized: ChronosChangeT; preview: SchedulePreviewT; expected_etag: string | null }
    // the card binds the revision the owner saw, not Chronos's own
    const normalized =
      carried.op === 'update' || carried.op === 'delete'
        ? ({ ...r.normalized, base_etag: carried.base_etag } as ChronosChangeT)
        : r.normalized
    return { ok: true, normalized, preview: r.preview, expectedEtag: r.expected_etag }
  }

  async apply(change: ChronosChangeT, expectedEtag: string | null, onceZone?: string): Promise<ApplyResult> {
    // the same refusal as validate's, at the writer too: a change that reaches apply by any other path is refused alike (Fable)
    const background = headlessOffMac(change, this.o.ownerHost ?? ownerHost(), await this.tickAlive())
    if (background) return { ok: false, code: 'schedule_invalid', message: background }
    const based = await this.rawBase(change)
    if (!based.ok)
      return { ok: false, code: 'schedule_conflict', message: 'The job changed after this change was drawn.' }
    change = based.change
    this.invalidate()
    const a = await this.call('apply', ['apply'], {
      change: this.inZone(change, onceZone),
      expected_etag: expectedEtag,
    })
    this.invalidate()
    const e = errOf(a)
    if (e) {
      const code =
        (['schedule_conflict', 'held', 'schedule_not_found', 'delete_failed'] as const).find(
          (c) => c === mapCode(e.code),
        ) ?? 'schedule_invalid'
      return { ok: false, code, message: e.message }
    }
    return { ok: true, etag: (a as { etag: string | null }).etag }
  }

  async setPaused(scope: { id: string } | 'all', paused: boolean) {
    this.invalidate()
    const r = await this.call('pause', ['pause'], { scope, paused })
    this.invalidate()
    const e = errOf(r)
    if (e) throw new AdapterError('exit', `pause: ${e.code}: ${e.message}`)
  }

  async disable(id: string) {
    this.invalidate()
    const r = await this.call('disable', ['disable', id])
    this.invalidate()
    const e = errOf(r)
    if (e) throw new AdapterError('exit', `disable: ${e.code}: ${e.message}`)
    return { etag: (r as { etag: string }).etag }
  }

  async approved(id: string) {
    const r = (await this.call('approved', ['approved', id])) as {
      content_hash: string
      prompt: string
      guard: string | null
      approved_at: string
      permissions?: unknown
      allowed_tools?: unknown
      triggers_count?: number
    } | null
    if (!r || errOf(r)) return null
    // the mode and tools as approved (#1765). A record from before Chronos kept them has neither: `tools` is then left out, "unknown"
    const mode = r.permissions
    const tools: { permissions: 'command' | 'full' | 'restricted'; allowed_tools: string[] } | undefined =
      (mode === 'full' || mode === 'restricted' || mode === 'command') &&
      Array.isArray(r.allowed_tools) &&
      r.allowed_tools.every((t) => typeof t === 'string')
        ? { permissions: mode, allowed_tools: r.allowed_tools as string[] }
        : undefined
    return {
      contentHash: r.content_hash,
      prompt: r.prompt,
      guard: r.guard,
      approvedAt: r.approved_at,
      ...(tools ? { tools } : {}),
      ...(r.triggers_count ? { triggers_count: r.triggers_count } : {}),
    }
  }

  /**
   * `chronos api config set ...` for `talos-app schedules adopt` (S3.7) and for pointing Chronos at the job-memory folder.
   * Chronos refuses while a `both` job remains.
   */
  async configSet(c: {
    sessionRunner?: 'talos' | 'hook'
    approvalRequired?: boolean
    memoryDir?: string
  }): Promise<{ ok: true } | { ok: false; code: string; message: string; blocking: string[] }> {
    const args: string[] = []
    if (c.sessionRunner) args.push('session_runner', c.sessionRunner)
    if (c.approvalRequired !== undefined) args.push('approval_required', String(c.approvalRequired))
    if (c.memoryDir) args.push('memory_dir', c.memoryDir)
    this.invalidate()
    const r = await this.call('config_set', ['config', 'set', ...args])
    this.invalidate()
    const e = errOf(r)
    if (e) {
      const blocking = (e.fields ?? []).map((f) => f.path).filter(Boolean)
      return { ok: false, code: e.code, message: e.message, blocking }
    }
    return { ok: true }
  }

  /**
   * What Chronos says about one run of a job, looked up by its id (`chronos api run-result`, not the newest few runs): its day, status,
   * trigger and report text (null when it left none). Null when the run is unknown or has not finished. For job memory, which takes
   * a background run in once it is over.
   */
  async runResult(
    id: string,
    runId: string,
  ): Promise<{ status: string; ds: string; report: string | null; trigger: string } | null> {
    const r = (await this.raw(['run-result', id, runId], undefined, undefined, true).catch(() => null)) as {
      run?: { status?: unknown; ds?: unknown; trigger?: unknown }
      report?: unknown
    } | null
    const run = r?.run
    if (!run || typeof run.status !== 'string' || typeof run.ds !== 'string' || run.status === 'running') return null
    return {
      status: run.status,
      ds: run.ds,
      trigger: typeof run.trigger === 'string' ? run.trigger : 'clock',
      report: typeof r?.report === 'string' ? r.report : null,
    }
  }

  /** What a pack for this job must be bound to, as Chronos hashes it (`chronos api memory-binding`): hex sha256, or null. */
  async memoryBinding(id: string): Promise<string | null> {
    const r = (await this.raw(['memory-binding', id], undefined, undefined, true).catch(() => null)) as {
      sha256?: unknown
    } | null
    return typeof r?.sha256 === 'string' && /^[0-9a-f]{64}$/.test(r.sha256) ? r.sha256 : null
  }

  // ---- runs ------------------------------------------------------------------------------------------------------

  async dueForSession(current?: string): Promise<DueForSession[]> {
    const own = current ? ['--bridge-instance', current] : []
    const r = await this.call('due_session', ['due', '--for', 'session', ...own])
    const e = errOf(r)
    if (e) throw new AdapterError('exit', `due: ${e.code}: ${e.message}`)
    // one slot that can't be read costs that slot, not the list; it is reported until Chronos prints it readably
    const due = parseChronosDue(r)
    if (!due.ok) throw new AdapterError('parse', `chronos api due: ${due.message}`)
    this.noteUnreadable('due', due.bad)
    return due.due
  }

  async claim(
    id: string,
    a: {
      runId: string
      ds: string | null
      fireAt: string | null
      manual: boolean
      again: boolean
      bridgeInstance: string
    },
  ): Promise<ClaimResult> {
    this.invalidate()
    const r = await this.call('claim', ['claim', id], {
      run_id: a.runId,
      ds: a.ds,
      fire_at: a.fireAt,
      manual: a.manual,
      again: a.again,
      runner: 'session',
      bridge_instance: a.bridgeInstance,
    })
    this.invalidate()
    const e = errOf(r)
    if (e) {
      const code = mapCode(e.code)
      if (code === 'schedule_invalid' || code === 'schedule_not_found') return { ok: false, reason: code }
      throw new AdapterError('exit', `claim: ${e.code}: ${e.message}`)
    }
    const c = r as
      | { ok: true; run_id: string; ds: string }
      | { ok: false; reason: Exclude<ClaimResult, { ok: true }>['reason'] }
    return c.ok ? { ok: true, runId: c.run_id, ds: c.ds } : { ok: false, reason: c.reason }
  }

  async finish(
    id: string,
    a: { runId: string; status: 'ok' | 'failed' | 'timed_out' | 'session_ended'; report: string },
  ) {
    this.invalidate()
    const r = await this.call('finish', ['finish', id], { run_id: a.runId, status: a.status, report: a.report })
    this.invalidate()
    const e = errOf(r)
    if (e) {
      if (mapCode(e.code) === 'schedule_not_found') return { ok: false as const, reason: 'not_owner' as const }
      throw new AdapterError('exit', `finish: ${e.code}: ${e.message}`)
    }
    return r as { ok: true } | { ok: false; reason: 'not_owner' | 'late' }
  }

  async orphanedSessionClaims(current: string) {
    const r = await this.call('orphans', ['orphans', '--bridge-instance', current])
    const e = errOf(r)
    if (e) throw new AdapterError('exit', `orphans: ${e.code}: ${e.message}`)
    const read = parseChronosOrphans(r)
    if (!read.ok) throw new AdapterError('parse', `chronos api orphans: ${read.message}`)
    this.noteUnreadable('orphans', read.bad)
    return read.orphans.map((o) => ({
      id: o.id,
      ds: o.ds,
      runId: o.run_id,
      bridgeInstance: o.bridge_instance ?? '',
    }))
  }

  private noteUnreadable(list: string, bad: string[]) {
    if (bad.length) {
      this.unreadableLists.set(list, bad)
      this.o.onProblem?.(new AdapterError('parse', `chronos api ${list}: ${bad.join('; ')}`.slice(0, 400)))
    } else this.unreadableLists.delete(list)
  }

  /** What Chronos supports beyond api 1 (`times`, `meta`), as its `version` said at discovery. */
  hasFeature(f: string): boolean {
    return this.features.includes(f)
  }

  async startHeadless(id: string, a: { again: boolean; ds?: string | undefined }) {
    this.invalidate()
    const r = await this.call('start', ['start', id], { again: a.again, ...(a.ds ? { ds: a.ds } : {}) })
    this.invalidate()
    const e = errOf(r)
    if (e)
      return {
        ok: false as const,
        code:
          mapCode(e.code) === 'schedule_not_found' ? ('schedule_not_found' as const) : ('schedule_invalid' as const),
        message: e.message,
      }
    const s = r as
      | { ok: true; run_id: string; ds: string }
      | { ok: false; code: 'already_running' | 'headless_blocked' | 'held' | 'schedule_invalid'; message: string }
    return s.ok ? { ok: true as const, runId: s.run_id, ds: s.ds } : s
  }

  async sessionPrompt(id: string): Promise<SessionPromptResult> {
    const r = await this.call('session_prompt', ['session-prompt', id])
    const e = errOf(r)
    if (e) {
      const code = mapCode(e.code)
      if (code === 'held' || code === 'schedule_invalid' || code === 'schedule_not_found') return { ok: false, code }
      throw new AdapterError('exit', `session-prompt: ${e.code}: ${e.message}`)
    }
    const p = r as { guard: string | null; prompt: string; content_hash: string }
    return { ok: true, guard: p.guard, prompt: p.prompt, contentHash: p.content_hash }
  }

  // ---- health ----------------------------------------------------------------------------------------------------

  async health(): Promise<SchedulerHealthT> {
    const out = await this.raw(['snapshot'])
    const p = parseChronosSnapshot(out)
    if (!p.ok)
      throw new AdapterError('parse', `chronos api snapshot: unreadable: ${p.message}`, p.message.split(':')[0])
    const schedules = p.jobs.map((j) => scheduleFromChronos(j, { thread_id: null, offerAgeS: null }))
    return this.healthFrom(p.head, schedules, p.unreadable)
  }

  private async healthFrom(
    head: {
      as_of: string
      tz: string
      session_runner: 'talos' | 'hook'
      approval_required: boolean
      paused_all: boolean
      tick_age_s: number | null
      registry_synced_folder: boolean
    },
    jobs: ScheduleT[],
    unreadable: Array<{ id: string; unreadable: string }>,
  ): Promise<SchedulerHealthT> {
    const answer = await this.call('health', ['health'])
    const failed = errOf(answer)
    // Chronos v0.3.0 answers `health` with registry_unreadable on an install with no jobs.json yet, although `snapshot`
    // reads it as empty. Until that is fixed upstream an unreadable health answer is an issue, not a crash.
    const h: ChronosHealthT = failed
      ? {
          as_of: head.as_of,
          tz: head.tz,
          session_runner: head.session_runner,
          paused_all: head.paused_all,
          tick_age_s: head.tick_age_s,
          session_beat_age_s: null,
          headless: 'unknown',
          blocked: null,
          tcc_suspected: false,
          claude_path_changed: false,
          registry_synced_folder: head.registry_synced_folder,
          issues:
            failed.code === 'registry_unreadable' && jobs.length === 0
              ? []
              : [{ code: 'registry_unreadable', schedule_id: null }],
        }
      : (answer as ChronosHealthT)
    const since = h.as_of
    const issues: HealthIssueT[] = []
    const add = (i: HealthIssueT) => {
      if (!issues.some((x) => x.code === i.code && x.schedule_id === i.schedule_id)) issues.push(i)
    }
    if (h.session_runner !== 'talos' || !head.approval_required) add(issueFor('session_runner_conflict', since, null))
    if (h.paused_all) add(issueFor('paused_all', since, null))
    const grouped = new Map<string, string[]>()
    for (const i of h.issues) {
      if (!ISSUES[i.code]) continue
      if (NAMES_JOBS.has(i.code)) {
        grouped.set(i.code, [...(grouped.get(i.code) ?? []), ...(i.schedule_id ? [i.schedule_id] : [])])
        continue
      }
      add(issueFor(i.code as HealthIssueT['code'], since, i.schedule_id))
    }
    // named as the list names them; a job the list has no row for keeps its id
    const nameOf = new Map(jobs.map((j) => [j.id, j.name]))
    for (const [code, ids] of grouped) {
      const [, base] = ISSUES[code] as [string, string, string | null]
      const names = ids.map((id) => nameOf.get(id) ?? id)
      const text = !ids.length
        ? base
        : code === 'held_jobs'
          ? heldJobsText(names)
          : listIds(`${base.replace(/\.$/, '')}: `, names, '.', base)
      add(issueFor(code as HealthIssueT['code'], since, ids.length === 1 ? (ids[0] as string) : null, text))
    }
    // off a Mac a job that runs by itself in the background runs only with the scheduler's timer beating, and a restricted one not
    // at all yet: say which, once (Fable)
    if ((this.o.ownerHost ?? ownerHost()) !== 'mac') {
      const beating = tickBeating(h.tick_age_s)
      const stuck = jobs
        .filter((j) => j.enabled && (j.permissions !== 'full' || (j.runner !== 'session' && !beating)))
        .map((j) => j.id)
      if (stuck.length)
        add({
          code: 'cannot_run_here',
          severity: 'warn',
          text: say({
            mac: '',
            linux: cannotRunText(stuck),
          }),
          fix: say({
            mac: '',
            linux: beating
              ? "Give them full permissions: a job limited to the tools it lists can't run on this computer yet."
              : 'Run the Talos installer again so its background timer runs, or set them to run in a Talos thread with full permissions.',
          }),
          schedule_id: stuck.length === 1 ? (stuck[0] as string) : null,
          since,
        })
    }
    if (h.tcc_suspected) add(issueFor('tcc_suspected', since, null))
    if (h.registry_synced_folder) add(issueFor('registry_synced_folder', since, null))
    // a timer that was taken out is said at once, not when its last beat is old
    const off = jobs.length > 0 && this.isOff(h.tick_age_s)
    if (off || (h.tick_age_s !== null && h.tick_age_s > TICK_STALE_S))
      add({ ...issueFor('tick_missing', since, null), ...(off ? TIMER_OUT : {}) })
    const behind = this.onMac() ? behindIssue(schedulerCopy(this.copyEnv())) : null
    if (behind) add(behind)
    const lists = [...this.unreadableLists.keys()]
    const unreadableIds = unreadable.map((u) => u.id)
    if (unreadableIds.length || lists.length)
      add(issueFor('registry_unreadable', since, null, unreadableText(unreadableIds, lists)))
    if (jobs.length > MAX_SCHEDULES_PER_SNAPSHOT) add(issueFor('truncated', since, null))
    const order = { error: 0, warn: 1, info: 2 } as const
    issues.sort((a, b) => order[a.severity] - order[b.severity])
    return {
      state: healthState(issues, h.paused_all),
      adapter: { id: 'chronos', version: this.version, api: 1 },
      tz: h.tz,
      host_label: this.o.hostLabel ?? say({ mac: 'This Mac', linux: 'This computer' }),
      session_runner: h.session_runner,
      paused_all: h.paused_all,
      headless: h.headless,
      tick_age_s: h.tick_age_s,
      issues: issues.slice(0, 10),
      checked_at: h.as_of,
    }
  }

  /**
   * `chronos api probe` runs one launchd job and waits up to Chronos's `probe_timeout_s` (120 s by default; its README says
   * not to wait on it synchronously). It gets its own deadline, past that, and a slow answer is never a health problem.
   */
  async retryHeadless() {
    this.invalidate()
    const out = await this.raw(['probe'], undefined, PROBE_DEADLINE_MS, true)
    this.invalidate()
    const e = errOf(out)
    if (e) return { ok: false, text: e.message }
    const p = CHRONOS_API.probe.safeParse(out)
    if (!p.success) return { ok: false, text: 'The probe answered something unreadable.' }
    const r = p.data as { ok: boolean; text: string }
    return { ok: r.ok, text: r.text }
  }

  onMac() {
    return (this.o.ownerHost ?? ownerHost()) === 'mac'
  }
  private copyEnv(): CopyEnv {
    return {
      userHome: this.o.env?.home ?? homedir(),
      ...(this.o.config ? { config: this.o.config } : {}),
      ...(this.o.copy?.repo ? { repo: this.o.copy.repo } : {}),
      ...(this.o.copy?.raw ? { raw: this.o.copy.raw } : {}),
    }
  }
  private tools() {
    const run = this.o.runTool
    return { uid: process.getuid?.() ?? 0, home: this.o.env?.home ?? homedir(), ...(run ? { run } : {}) }
  }
  /** Asks launchd for one look at the jobs now, beside its own every 300 s (due-timer.ts). */
  async startLook() {
    return this.onMac() ? startLook(this.tools()) : null
  }
  /** A refresh of the scheduler's files was put off (a job was running) and is still to be done, or launchd can't start it. */
  updatePending(): boolean {
    return this.onMac() && updatePending(this.copyEnv())
  }
  /** Brings the scheduler that runs up to this Talos (refresh-live.sh). `unseen`: nobody reads the answer. */
  async updateScheduler(o: { unseen?: boolean } = {}): Promise<UpdateResult> {
    const env = this.env()
    delete env.CHRONOS_NOW
    const r = await updateScheduler(this.copyEnv(), {
      env,
      ...o,
      ...(this.o.copy?.run ? { run: this.o.copy.run } : {}),
    })
    this.invalidate()
    return r
  }

  /**
   * Restart scheduler: launchd's kickstart on a Mac, the systemd user timer on Linux; behind `runTool`, so tests never touch either.
   * A scheduler that is behind this Talos is brought up to date first. `ok` means that the update (if one was due) finished AND launchd
   * has the tick; anything less says what did happen, both halves. While a refresh is replacing files the tick is not touched at all.
   * A timer that Remove Talos took out is put back first, unless something else of the owner's starts the tick.
   */
  async restartScheduler() {
    this.invalidate()
    const tools = this.tools()
    let notUpdated = ''
    if (this.onMac()) {
      if (updateRunning(this.copyEnv())) return { ok: false, text: STILL_UPDATING }
      if (await this.schedulesOff()) {
        const back = await putTimerBack(this.copyEnv(), {
          env: this.env(),
          ...(this.o.copy?.run ? { run: this.o.copy.run } : {}),
        })
        if (back === null) return { ok: false, text: STILL_UPDATING }
        if (!back) return { ok: false, text: TIMER_NOT_BACK }
        const l = await loadTick(tools)
        this.invalidate()
        return l.ok ? { ok: true, text: 'Your schedules are on again.' } : l
      }
      const c = schedulerCopy(this.copyEnv())
      if ((c?.state === 'behind' && !c.gone) || starterGone(this.copyEnv())) {
        const u = await this.updateScheduler()
        if (u.how === 'busy') return { ok: false, text: u.text }
        if (u.how === 'updated') {
          const l = await loadTick(tools)
          this.invalidate()
          return l.ok
            ? { ok: true, text: u.text }
            : { ok: false, text: `The scheduler was updated, but may not be running. ${l.text}` }
        }
        if (u.how === 'not') notUpdated = u.text
      }
    }
    const r = await restartTick({ host: this.o.ownerHost ?? ownerHost(), ...tools })
    this.invalidate()
    if (notUpdated) return { ok: false, text: `${r.ok ? 'Restarted.' : r.text} ${notUpdated}` }
    return r
  }

  private pathsFrom(jobsFile: string, stateDir: string): string[] {
    const cfgDir = dirname(jobsFile)
    // the state dir's parent holds PAUSED, paused-jobs/ and headless.blocked; jobs/ holds the prompts
    return [jobsFile, cfgDir, join(cfgDir, 'jobs'), stateDir, dirname(stateDir)]
  }

  watchPaths(): string[] {
    return this.paths
  }
}
