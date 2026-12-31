// The files the hub and the desktop supervisor share under $TALOS_APP_HOME (docs/OPTION-C.md "Files"). The supervisor
// writes workers.json and each worker's nonce; the hub writes wake, control, command, stop and ready. All 0600 in 0700 folders.
import { randomBytes } from 'node:crypto'
import { linkSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  readWorkersFile,
  supervisorFresh,
  ThreadId,
  type threadSessionMode,
  WAKE_CAPPED_ACTIONS,
  WAKE_STATE_TAKEN_MAX,
  WakeFile,
  type WakeFileT,
  WakeState,
  WakeTaken,
  type WakeTakenT,
  WORKER_FILES,
  WORKER_LIVE_STATES,
  WorkerEntry,
  type WorkerEntryT,
  WorkerReady,
  type WorkerReadyT,
  type WorkersReadT,
} from '@talos-app/protocol'
import { ensureDir, readJsonFile, smallText, writeFileAtomic } from '../fsutil.ts'

import { configuredRuntime, readSdkDefault, sdkDesktopPath } from '../sdk-thread/default-runtime.ts'
import { workerDir } from './nonce.ts'

export { NONCE_IN_FILE, readNonce, workerDir } from './nonce.ts'

export const workersJsonPath = (home: string) => join(home, 'workers.json')

/** A stopped receiver has a known next launch only when neither registry still names a running query. */
export function workerAwaitingLaunch(home: string, thread: string, runtime: 'cli' | 'sdk', now: number): boolean {
  const panes = readSupervisorWorkers(home)
  if (!panes || !supervisorFresh(panes, now) || panes.unavailable.includes(thread)) return false
  const sdk = readSdkEntries(home, new Set([thread]))
  if (sdk.unavailable.includes(thread)) return false
  const pane = panes.threads[thread]
  const query = sdk.threads[thread]
  const owner = runtime === 'sdk' ? query : pane
  // only the owner's launch in progress is a known next launch; a `starting` entry in the other registry is not
  const resting = (e: WorkerEntryT) =>
    (e === owner && e.state === 'starting') ||
    (e.pane_pid === 0 && (e.state === 'parked' || e.state === 'off' || e.state === 'failed'))
  return !!owner && (!pane || resting(pane)) && (!query || resting(query))
}

/**
 * A message for an SDK thread whose pane is still up, its switch waiting for a job or a draft: the pane takes it (worker-lifecycle/workers.ts,
 * the Mac's WorkerWakes.swift). The runner would hold it until the pane is gone. Only a message, and only from a supervisor that says it
 * takes one: a control in `wake`, or an older Mac app, is the runner's.
 */
export function paneTakesMessage(home: string, thread: string, now: number): boolean {
  if (readWake(home, thread)?.action !== 'pointer') return false // workers.json is read only when one waits
  const panes = readSupervisorWorkers(home)
  if (!panes?.supervisor.takes_switching_messages || panes.unavailable.includes(thread)) return false
  const state = panes.threads[thread]?.state
  return supervisorFresh(panes, now) && state !== undefined && WORKER_LIVE_STATES.includes(state)
}

/**
 * workers.json, re-read only when its mtime or size changed. A torn or invalid file reads as null; an entry the hub cannot
 * read costs that thread only (`unavailable`, protocol audit O3). The hub never writes the file, so nothing is lost by it.
 */
export class WorkersReader {
  private key = ''
  private cached: WorkersReadT | null = null
  constructor(private readonly home: string) {}

  /** Forgets what was read: the next `read` reads the file again, whatever its time and size say (a verified hello, router.workerHello). */
  refresh(): void {
    this.key = ''
    this.cached = null
  }

  /** When the SDK runner's hold on this thread ends (ms), if it still holds it while the thread changes runtime; null: no hold. Read fresh. */
  switchingUntil(thread: string): number | null {
    return sdkSwitchingUntil(this.home, thread)
  }

  /**
   * The supervisor's workers.json with the SDK runner's own file (`sdk-workers.json`) read in, for the threads whose runtime is `sdk`
   * in config.json NOW and for no other: a thread is in exactly one of them, and an entry left in the runner's file for a thread that is
   * a pane's again proves nothing. A missing or unreadable supervisor file reads as null.
   * A runner file that cannot be read makes its threads unavailable.
   */
  read(): WorkersReadT | null {
    const stat = (p: string): string => {
      try {
        const s = statSync(p)
        return `${s.mtimeMs}:${s.size}`
      } catch {
        return ''
      }
    }
    const desktop = sdkDesktopPath(this.home)
    const k = `${desktop ? stat(desktop) : ''}|${stat(workersJsonPath(this.home))}|${stat(sdkWorkersPath(this.home))}|${stat(join(this.home, 'config.json'))}`
    if (k === this.key) return this.cached
    const base = readSupervisorWorkers(this.home)
    this.key = k
    if (!base) {
      this.cached = null
      return null
    }
    const sdk = readSdkEntries(this.home)
    this.cached = {
      ...base,
      threads: { ...base.threads, ...sdk.threads },
      // a valid runner entry is the authority for its thread: it clears what the superseded pane entry left unreadable
      unavailable: [...new Set([...base.unavailable.filter((t) => !(t in sdk.threads)), ...sdk.unavailable])],
    }
    return this.cached
  }
}

export function readSupervisorWorkers(home: string): WorkersReadT | null {
  try {
    return readWorkersFile(readFileSync(workersJsonPath(home), 'utf8'))
  } catch {
    return null
  }
}

export const SDK_WORKERS_FILE = 'sdk-workers.json'
/** The SDK runner's own file: the entries of the threads whose runtime is `sdk` (apps/bridge/src/sdk-thread/store.ts writes it). */
export const sdkWorkersPath = (home: string) => join(home, SDK_WORKERS_FILE)

/** The session id the runner holds for an SDK thread now (sdk-workers.json), or undefined: no entry, or none readable. */
export function sdkLiveSessionId(home: string, thread: string): string | undefined {
  const all = readJsonFile<{ threads?: Record<string, { session_id?: unknown } | undefined> }>(
    sdkWorkersPath(home),
  )?.threads
  const id = all?.[thread]?.session_id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * The end of the runner's switch hold on a thread (sdk-workers.json `sdk_switching_until`, ms), or null. Not filtered by config: the
 * hold exists exactly while the thread has left `sdk` and the runner has not yet let go.
 */
export function sdkSwitchingUntil(home: string, thread: string): number | null {
  const all = readJsonFile<{ threads?: Record<string, unknown> }>(sdkWorkersPath(home))?.threads
  const v = (all?.[thread] as { sdk_switching_until?: unknown } | undefined)?.sdk_switching_until
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** The threads whose runtime is `sdk` in config.json now (none when it cannot be read: nothing is then the runner's to prove). */
export function configSdkIds(home: string): Set<string> {
  const out = new Set<string>()
  try {
    const config = readJsonFile<Parameters<typeof threadSessionMode>[0]>(join(home, 'config.json'))
    if (!Array.isArray(config?.threads)) return out
    const on = readSdkDefault(config, sdkDesktopPath(home))
    const valid = { ...config, threads: config.threads.filter((t) => t && typeof t.id === 'string') }
    for (const t of valid.threads) {
      if (ThreadId.safeParse(t.id).success && configuredRuntime(valid, t, on) === 'sdk') out.add(t.id)
    }
  } catch {
    // unreadable: none
  }
  return out
}

/**
 * The entries of sdk-workers.json for these threads that the hub can read, and the threads it could not (their session is neither off
 * nor guessed at): an entry that does not parse, or every one of these threads when the file itself is torn.
 */
export function readSdkEntries(
  home: string,
  only = configSdkIds(home),
): { threads: Record<string, WorkerEntryT>; unavailable: string[] } {
  const out: Record<string, WorkerEntryT> = {}
  const bad: string[] = []
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(sdkWorkersPath(home), 'utf8'))
  } catch (e) {
    return { threads: out, unavailable: (e as NodeJS.ErrnoException).code === 'ENOENT' ? bad : [...only] }
  }
  const threads = (raw as { threads?: unknown } | null)?.threads
  if (!threads || typeof threads !== 'object' || Array.isArray(threads)) return { threads: out, unavailable: [...only] }
  for (const [id, e] of Object.entries(threads)) {
    if (!only.has(id)) continue
    const r = WorkerEntry.safeParse({ ...(e as object), runtime: 'sdk' })
    if (r.success) out[id] = r.data
    else bad.push(id)
  }
  return { threads: out, unavailable: bad }
}

/** Logs a bookkeeping failure that must not stop a wake (the caller's logger). */
export type WakeWarn = (msg: string, fields: Record<string, unknown>) => void

/** The bridge's record per thread, `workers/<thread>/wake-written.json`: the capped wakes it wrote, newest WAKE_STATE_TAKEN_MAX. */
function readWritten(dir: string): WakeTakenT[] {
  const kept = readJsonFile<{ v?: unknown; capped?: unknown }>(join(dir, WORKER_FILES.wakeWritten))
  if (kept?.v !== 1 || !Array.isArray(kept.capped)) return []
  return kept.capped
    .map((e) => WakeTaken.safeParse(e))
    .flatMap((r) => (r.success ? [r.data] : []))
    .slice(-WAKE_STATE_TAKEN_MAX)
}

const cappedEntry = (w: WakeFileT): WakeTakenT | undefined =>
  (WAKE_CAPPED_ACTIONS as readonly string[]).includes(w.action) && Number.isFinite(Date.parse(w.at))
    ? { at: Date.parse(w.at), action: w.action as WakeTakenT['action'] }
    : undefined

/** Writes `wake` into `file` (atomic replace, 0600); the record of a capped one follows, and its failure only goes to `warn`. */
function writeWakeShape(file: string, home: string, wake: WakeFileT, warn: WakeWarn): void {
  const dir = workerDir(home, wake.thread_id)
  ensureDir(join(home, 'workers'))
  ensureDir(dir)
  const parsed = WakeFile.parse(wake)
  writeFileAtomic(join(dir, file), `${JSON.stringify(parsed)}\n`, 0o600)
  const entry = cappedEntry(parsed)
  if (!entry) return
  try {
    const capped = [...readWritten(dir), entry].slice(-WAKE_STATE_TAKEN_MAX)
    writeFileAtomic(join(dir, WORKER_FILES.wakeWritten), `${JSON.stringify({ v: 1, capped })}\n`, 0o600)
  } catch (e) {
    warn('wake record not written', { thread: wake.thread_id, error: (e as Error).message })
  }
}

/**
 * Writes (replaces) a thread's message wake file: a `pointer`, never a control (those go through writeControl, so a message can
 * never replace an owner's tap, BSUP-5). The supervisor takes it by renaming, so a rewrite never loses a wake.
 */
export function writeWake(home: string, wake: WakeFileT, warn: WakeWarn = () => {}): void {
  if (wake.action !== 'pointer') throw new Error('writeWake carries pointers only; a control goes through writeControl')
  writeWakeShape(WORKER_FILES.wake, home, wake, warn)
}

/** Does the supervisor say, in workers.json (`supervisor.reads_control`), that its reader takes `control`? Missing, torn or unreadable: no. */
export function supervisorReadsControl(home: string): boolean {
  return readSupervisorWorkers(home)?.supervisor.reads_control === true
}

/**
 * Writes (replaces) a thread's control: the owner's tap (park, resume, restart, fresh; the governor's park too), the same JSON as a
 * wake, the same atomic replace and 0600. Only the control itself can fail the call; the record of a capped one (restart, fresh)
 * is written after it, and a failure there goes to `warn`.
 *
 * WHERE IT GOES is decided here, at write time, from workers.json: when the supervisor says it reads `control`
 * (`supervisor.reads_control`), the control goes to `workers/<id>/control`, a file a message pointer never touches (BSUP-5; the
 * newest control replaces an older one, the last tap wins). When the flag is absent, false, or workers.json is missing or
 * unreadable (an older supervisor, or the Mac app's, which reads `wake` only), the control goes to `wake`, so a tap is never left
 * in a file nobody reads.
 *
 * A slash command or a Stop is not a control: those have files of their own (writeCommand, writeStop), which nothing here can replace.
 */
export function writeControl(home: string, wake: WakeFileT, warn: WakeWarn = () => {}): void {
  if (wake.action === 'pointer') throw new Error('writeControl carries controls only; a pointer goes through writeWake')
  if (wake.action === 'command') throw new Error('writeControl carries no command; writeCommand and writeStop do')
  writeWakeShape(supervisorReadsControl(home) ? WORKER_FILES.control : WORKER_FILES.wake, home, wake, warn)
}

/** One `command` wake as text, in the thread's folder (made when missing). */
function commandFile(home: string, wake: WakeFileT): { dir: string; text: string } {
  if (wake.action !== 'command') throw new Error('only a command goes through writeCommand and writeStop')
  const text = `${JSON.stringify(WakeFile.parse(wake))}\n`
  const dir = workerDir(home, wake.thread_id)
  ensureDir(join(home, 'workers'))
  ensureDir(dir)
  return { dir, text }
}

/**
 * Leaves a slash command for a thread on the SDK, in a file of its own that only the runner takes away. False: an earlier one is still
 * unread, and nothing was written. The file is linked into place, which fails when the name exists, so not even two writers at once can
 * replace a command the owner was told is on its way (#1821).
 */
export function writeCommand(home: string, wake: WakeFileT): boolean {
  const { dir, text } = commandFile(home, wake)
  const tmp = join(dir, `.${randomBytes(8).toString('hex')}.tmp`)
  try {
    writeFileAtomic(tmp, text, 0o600)
    linkSync(tmp, join(dir, WORKER_FILES.command))
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw e
  } finally {
    rmSync(tmp, { force: true })
  }
}

/**
 * Leaves the owner's Stop for a thread on the SDK, apart from everything else, so nothing holds it back and nothing replaces it. A newer
 * Stop does replace an unread one: it names the turn that runs now, so the older one is the same stop or is for a turn that has ended.
 */
export function writeStop(home: string, wake: WakeFileT): void {
  const { dir, text } = commandFile(home, wake)
  writeFileAtomic(join(dir, WORKER_FILES.stop), text, 0o600)
}

/**
 * The capped wakes the reader will count for a thread, as the bridge best knows before it writes another (the `at` of each, in
 * ms). With the reader's own state file (WORKER_FILES.wakeState): what it took, plus the wake still waiting in the file if that
 * one is capped, so a double tap is refused up front. Without one (an older reader, or none yet): the bridge's record of the
 * capped wakes it wrote, which also counts any the reader then refused. The same wake is counted once (its `at` and action).
 */
export function wakeCapTimes(home: string, threadId: string): number[] {
  const dir = workerDir(home, threadId)
  const state = WakeState.safeParse(readJsonFile(join(dir, WORKER_FILES.wakeState)))
  // a capped wake still waiting: in `control` (where controls go now), or in `wake` (one an older bridge left there)
  const waiting = [readControl(home, threadId), readWake(home, threadId)].flatMap((p) => {
    const e = p ? cappedEntry(p) : undefined
    return e ? [e] : []
  })
  const entries = state.success ? [...state.data.taken, ...waiting] : readWritten(dir)
  const seen = new Map(entries.map((e) => [`${e.at}:${e.action}`, e.at]))
  return [...seen.values()]
}

export function readControl(home: string, threadId: string): WakeFileT | undefined {
  const r = WakeFile.safeParse(readJsonFile(join(workerDir(home, threadId), WORKER_FILES.control)))
  return r.success ? r.data : undefined
}

export function readWake(home: string, threadId: string): WakeFileT | undefined {
  const raw = readJsonFile(join(workerDir(home, threadId), WORKER_FILES.wake))
  const r = WakeFile.safeParse(raw)
  return r.success ? r.data : undefined
}

/** The hub's nudge: "look at this thread's pane". No content: the file's presence is all there is (the supervisor reads nothing from it). */
export function writeLook(home: string, threadId: string): void {
  const dir = workerDir(home, threadId)
  ensureDir(join(home, 'workers'))
  ensureDir(dir)
  writeFileAtomic(join(dir, WORKER_FILES.look), '{"v":1}\n', 0o600)
}

/**
 * Until when the supervisor owes this thread a typed line none of which has gone to the terminal yet (workers.json, as it is now), or
 * undefined: nothing is owed, the line is already in the input box, its Enter may have gone, or the session is being ended (a park or a
 * restart waits for its turn): there the supervisor types nothing either, and a message read now would be cut off.
 */
export function pointerOwedUntil(home: string, threadId: string): string | undefined {
  const file = readJsonFile<{ threads?: Record<string, Record<string, unknown> | undefined> }>(workersJsonPath(home))
  const e = file?.threads?.[threadId]
  if (!e || e.enter_owed || e.enter_uncertain || (e.state !== 'live' && e.state !== 'busy')) return undefined
  return typeof e.pointer_owed_until === 'string' ? e.pointer_owed_until : undefined
}

/** Tells the supervisor that the line it owes until `until` is not needed: the session was told at the end of its turn. */
export function writeHanded(home: string, threadId: string, until: string): void {
  writeFileAtomic(join(workerDir(home, threadId), WORKER_FILES.handed), `${JSON.stringify({ v: 1, until })}\n`, 0o600)
}

/** Takes the nudge once (renamed aside, then deleted): true when there was one. */
export function takeLook(home: string, threadId: string): boolean {
  const taken = join(workerDir(home, threadId), `${WORKER_FILES.look}.taken.${randomBytes(8).toString('hex')}`)
  try {
    renameSync(join(workerDir(home, threadId), WORKER_FILES.look), taken)
  } catch {
    return false
  }
  rmSync(taken, { recursive: true, force: true })
  return true
}

export function writeReady(home: string, ready: WorkerReadyT): void {
  const dir = workerDir(home, ready.thread_id)
  ensureDir(join(home, 'workers'))
  ensureDir(dir)
  writeFileAtomic(join(dir, WORKER_FILES.ready), `${JSON.stringify(WorkerReady.parse(ready))}\n`, 0o600)
}

/** A warm request older than this is left over (the supervisor was away, or an older one that never reads it): nothing starts for it. */
export const WARM_FRESH_MS = 30_000

/** "The owner is typing into this thread" (router/warm.ts), in a file of its own: it can never replace a wake or a control. */
export const writeWarm = (home: string, threadId: string, nowMs: number): void =>
  writeAsk('warm', home, threadId, nowMs)

/** "Park if you are at rest" (memory-rest.ts), likewise. */
export const writeRest = (home: string, threadId: string, nowMs: number): void =>
  writeAsk('rest', home, threadId, nowMs)

function writeAsk(name: 'warm' | 'rest', home: string, threadId: string, nowMs: number): void {
  const dir = workerDir(home, threadId)
  ensureDir(join(home, 'workers'))
  ensureDir(dir)
  writeFileAtomic(join(dir, name), `${nowMs}\n`, 0o600)
}

/** Takes the thread's warm request, once: true when there is one and it is still fresh. */
export const takeWarm = (home: string, threadId: string, nowMs: number): boolean =>
  takeAsk('warm', home, threadId, nowMs)

export const takeRest = (home: string, threadId: string, nowMs: number): boolean =>
  takeAsk('rest', home, threadId, nowMs)

function takeAsk(name: 'warm' | 'rest', home: string, threadId: string, nowMs: number): boolean {
  const file = join(workerDir(home, threadId), name)
  try {
    const at = Number(smallText(file, 32, true))
    rmSync(file, { force: true })
    return Math.abs(nowMs - at) < WARM_FRESH_MS
  } catch {
    return false // none
  }
}
