import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { movedTurnId, type SessionStateT } from '@talos-app/protocol'
import { readJsonFile, removeFile, writeFileAtomic } from './fsutil.ts'
import { windowFor } from './router/worker-context.ts'
import type { SdkContextFile } from './sdk-thread/context-meter.ts'
import { readSmallFile } from './small-file.ts'
export const MAIN_POINTER = 'Talos: new message for the main session. Call read_inbound.'
/** What stands before the owner's message when the supervisor starts the turn with it (supervisor/main-first-request.ts). */
export const MAIN_FIRST_LINE =
  'Talos: new message for the main session, already read for you: this is what read_inbound gave. Answer it; do not call read_inbound for it.'
/** The same for a thread's own session (sdk-thread/first-turn.ts). */
export const THREAD_FIRST_LINE =
  'Talos: new message in this thread, already read for you: this is what read_inbound gave. Answer it; do not call read_inbound for it.'
export const MAIN_REWOUND_LINE =
  'Talos: the chat was rewound to this message. Keep it as context only. Answer the next request.'
export const FIRST_LINES = [MAIN_FIRST_LINE, THREAD_FIRST_LINE, MAIN_REWOUND_LINE]
/**
 * The whole first message: that line, then the result as `read_inbound` writes it, so nothing in the owner's words can pose as a field.
 * An `@` is written as JSON writes any character: Claude Code would otherwise open what `@name` names, which it does not do in a tool's result.
 */
export const firstRequestText = (result: string, line = MAIN_FIRST_LINE) =>
  `${line}\n${result.replaceAll('@', '\\u0040')}`
/** The result in such a message, or undefined for any other text. */
export function firstRequestResult(text: string): string | undefined {
  const line = FIRST_LINES.find((l) => text.startsWith(`${l}\n`))
  return line === undefined ? undefined : text.slice(line.length + 1)
}
/** The owner's own words in such a message, or undefined for any other text. */
export function firstRequestWords(text: string): string | undefined {
  const result = firstRequestResult(text)
  if (result === undefined) return undefined
  try {
    const { messages } = JSON.parse(result) as { messages: Array<{ content: string }> }
    return messages.map((m) => m.content).join('\n\n')
  } catch {
    return undefined
  }
}
/** In a reply's result: it confirmed what Main was handed, and Main's inbox is empty. */
export const CONFIRMED_NOTE =
  'Message confirmed, nothing else is waiting: no more read_inbound until Talos tells you of a new message.'
export const MAIN_WAKE_FILE = 'run/main-sdk-wake'
/** The cut-turn marker the SDK host leaves while a turn runs (supervisor/main-sdk.ts). */
export const MAIN_TURN_FILE = 'run/main-sdk-turn'
/**
 * What a reader (the Mac app: "the SDK Main has a turn running") treats as running: the file is there and its `at` (wall-clock ms) is
 * younger than this. The host writes it again at least every 60 s while a turn runs, even with no stream event, so an older one is a
 * supervisor that left mid-turn (the file stays then, for the restart continuation) and no turn is running.
 */
export const MAIN_TURN_STALE_MS = 150_000

/**
 * Beside the live file: the thread SDK Main's running turn is answering, written by read_inbound (the only place Main is handed the owner's
 * words) with the turn's epoch from the live file. The state carries it only while that same turn runs, so a later turn never inherits it.
 */
export const MAIN_TURN_THREAD_FILE = 'run/main-sdk-turn-thread'

/** The thread of the newest owner message (words, or files with or without words) in a batch Main was just handed: the one its reply goes to. */
export function turnThreadOf(
  messages: ReadonlyArray<{ meta: { trust?: unknown; kind?: unknown; thread_id?: unknown } }>,
): string | undefined {
  for (const m of [...messages].reverse()) {
    const t = m.meta.thread_id
    if (m.meta.trust === 'owner' && (m.meta.kind === 'text' || m.meta.kind === 'file') && typeof t === 'string' && t)
      return t
  }
  return undefined
}

/** The thread the turn of `epoch` answers (what read_inbound noted), or none: another epoch's file says nothing about this one. */
export function readMainTurnThread(home: string, epoch: string): string | undefined {
  const f = readJsonFile<{ epoch?: string; thread?: string }>(join(home, MAIN_TURN_THREAD_FILE))
  return f?.epoch === epoch && typeof f.thread === 'string' && f.thread.length <= 64 ? f.thread : undefined
}

export function noteMainTurnThread(home: string, thread: string | undefined) {
  if (!thread) return
  const live = readJsonFile<{ epoch?: string }>(join(home, MAIN_LIVE_FILE))
  if (typeof live?.epoch !== 'string') return
  // the first thread a turn names stays: a second read_inbound in the same turn must not move Stop off the thread still being answered
  if (readJsonFile<{ epoch?: string }>(join(home, MAIN_TURN_THREAD_FILE))?.epoch === live.epoch) return
  writeFileAtomic(join(home, MAIN_TURN_THREAD_FILE), JSON.stringify({ epoch: live.epoch, thread }))
}

export function raiseMainWake(home: string) {
  writeFileAtomic(join(home, MAIN_WAKE_FILE), randomUUID())
}
export function mainWake(home: string) {
  const f = readSmallFile(join(home, MAIN_WAKE_FILE), 36)
  return f.kind === 'data' ? f.text : null
}

/** The wake text Main last took, so a wake is counted once. */
export class WakeSeen {
  private last: string | null = null
  start(home: string): void {
    this.last = mainWake(home)
  }
  /** True when a wake newer than the last one taken is there; `take` marks it taken. */
  fresh(home: string, take = false): boolean {
    const wake = mainWake(home)
    if (!wake || wake === this.last) return false
    if (take) this.last = wake
    return true
  }
}

/**
 * The two files the Mac app and this supervisor read of each other for Main (both under `<home>/run/`, JSON with a wall-clock `at` in ms):
 *  - `main-sdk-live` (ours): `{pid, at}`, the supervisor's pid while claiming a Mac launch, then the SDK query child's pid. Refreshed every
 *    MAIN_LIVE_REFRESH_MS while it lives; removed only after the child is gone. The app reads "SDK Main is running" from it. The
 *    supervisor's pid also stands there while a stopped Main and its bridge stay here for want of an app (supervisor/main-stopped-claim.ts).
 *  - `main-app-pane` (the app's): `{active: "cli"|"sdk", pane_pid, at, fallback?}`, written again at least every 30 s while the app runs.
 *    `fallback: 1` says this app takes Main back to its pane when the SDK gives up, and tells the owner itself (#1814).
 */
export const MAIN_LIVE_FILE = 'run/main-sdk-live'
export const MAIN_LIVE_REFRESH_MS = 30_000
/**
 * Beside it (ours too): SDK Main's background tasks and subagents as the agents panel's snapshot, `{session, epoch, at, snapshot}`. The host
 * writes it when the rows change (at most every MAIN_AGENTS_WRITE_MS) and again every MAIN_AGENTS_REFRESH_MS while its child lives; the
 * bridge reads it, and a file older than MAIN_AGENTS_LIVE_MS (or gone) means the host stopped: the rows are then `unknown`.
 */
export const MAIN_AGENTS_FILE = 'run/talos-main-agents.json'
export const MAIN_AGENTS_WRITE_MS = 2_000
export const MAIN_AGENTS_REFRESH_MS = 5_000
export const MAIN_AGENTS_LIVE_MS = 20_000
/** Beside it (ours too): what Main's own messages say of its context window (sdk-thread/context-meter.ts). */
export const MAIN_CONTEXT_FILE = 'run/main-sdk-context.json'
export const MAIN_APP_PANE_FILE = 'run/main-app-pane'
/** The background helper's own record of the code it started from (supervisor/helper-record.ts); the Mac app reads it (#1806). */
export const HELPER_RECORD_FILE = 'run/talos-helper-record.json'
/** The Mac app's own mark that SDK Main gave up and Main went back to its pane while the config still says sdk (#1814). The distinctive stem keeps
 * the guards' bare-name rule from ever touching an ordinary file; only the app writes it. */
export const MAIN_SDK_FELLBACK_FILE = 'run/talos-main-sdk-fellback'
/** Beside it, the app writes the epoch milliseconds of the hold's FIRST write (every refresh writes it again, unchanged). The cap below is
 * measured from it, not from the latest rewrite of the word. Absent, unreadable or left over: the file's own time, as before (#371 item 3). */
export const MAIN_SWITCH_FIRST_FILE = 'run/main-sdk-switch-first'
/** The first time of the hold the owner was last told about (the 15-minute notice), so a restart does not tell again. */
export const MAIN_SWITCH_TOLD_FILE = 'run/main-sdk-switch-told'
/** All seven, for the guards' write-deny lists (guards/rules.ts), in the order they follow `run/main-sdk-switch` there and in the OS sandbox: the switch hold's first-time and told files, the pane, live and helper-record files, the host's agents hand-off and the SDK fallback mark
 * (writing 0 to the first-time file would release the hold at once). */
export const MAIN_APP_SIGNAL_FILES = [
  MAIN_SWITCH_FIRST_FILE,
  MAIN_SWITCH_TOLD_FILE,
  MAIN_APP_PANE_FILE,
  MAIN_LIVE_FILE,
  HELPER_RECORD_FILE,
  MAIN_AGENTS_FILE,
  MAIN_SDK_FELLBACK_FILE,
] as const
/** A stamp older than this is stale (both files above). */
export const STAMP_MAX_AGE_MS = 90_000
/** A stamp more than this ahead of our clock is not trusted: a clock that jumped, or a file written to outlast its time. */
export const STAMP_FUTURE_SLACK_MS = 5_000

export type StampAge = 'fresh' | 'stale' | 'future'
export function stampAge(at: unknown, now: number, maxAge = STAMP_MAX_AGE_MS): StampAge | 'invalid' {
  if (typeof at !== 'number' || !Number.isFinite(at)) return 'invalid'
  if (at - now > STAMP_FUTURE_SLACK_MS) return 'future'
  return now - at <= maxAge ? 'fresh' : 'stale'
}
/**
 * True only while a LIVE Mac app has said it will fall back to its pane and speak: its heartbeat is fresh (the same stamp rule as the pane
 * signal) and carries `fallback: 1`. An older app (no field), a stale or missing file, or a heartbeat from the future is not that: the
 * bridge then tells the owner as it always did, so Main never goes down silently.
 */
export function appWillFallBack(home: string, nowMs: number): boolean {
  const f = readJsonFile<{ at?: unknown; fallback?: unknown }>(join(home, MAIN_APP_PANE_FILE))
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return false
  return stampAge(f.at, nowMs) === 'fresh' && f.fallback === 1
}
/** The app says Main runs in its pane now: a fresh heartbeat on `cli` with a live pane child. */
export function appPaneRuns(home: string, nowMs: number): boolean {
  const f = readJsonFile<{ at?: unknown; active?: unknown; pane_pid?: unknown }>(join(home, MAIN_APP_PANE_FILE))
  if (f === null || typeof f !== 'object' || Array.isArray(f)) return false
  return stampAge(f.at, nowMs) === 'fresh' && f.active === 'cli' && typeof f.pane_pid === 'number' && f.pane_pid > 0
}
const toldFuture = new Set<string>()
/** A stamp from the future is audited once per file and value, then treated as absent. */
export function futureOnce(file: string, at: number, audit?: (event: string, fields?: Record<string, string>) => void) {
  const key = `${file}\0${at}`
  if (toldFuture.has(key)) return
  if (toldFuture.size > 64) toldFuture.clear()
  toldFuture.add(key)
  audit?.('main_stamp_in_future', { file })
}

export const MAIN_SWITCH_FILE = 'run/main-sdk-switch'
/** A hold older than this is ignored. The supervisor writes it again well inside this while it still waits. */
export const MAIN_SWITCH_MAX_AGE_MS = 120_000
export const MAIN_SWITCH_REFRESH_MS = 30_000
/** The app's hold: it rewrites the file every 30 s while its agent lock is held, so on a Mac a hold the lock stands behind counts up to this. */
export const APP_HOLD_LOCKED_MAX_AGE_MS = 15 * 60_000

export function pidAlive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
/** What the Mac app writes into the same file while it stops its pane for a switch (SupervisorMainRuntime.swift `holdMainInbound`): the word,
 * nothing else, so a bridge that only knows the word (an adopted pane's child after an app update) still sees the hold. */
export const APP_HOLD_WORD = 'queue'
/** A hold the app keeps refreshing is let go after this long, measured from its first time. */
export const APP_HOLD_CAP_MS = APP_HOLD_LOCKED_MAX_AGE_MS
/**
 * The app's hold: the file holds exactly its word. `at` is the file's own time (the app writes it again every 30 s while it waits and
 * removes it when its stop is done); `firstAt` is the time the first-time file names when that file is usable: a number, written within
 * the hold's own bound before the hold's last write (so one left by an earlier switch does not count), and not ahead of `now` (audited
 * once, then the file time counts). A time more than STAMP_FUTURE_SLACK_MS ahead of `now` is not trusted: audited once, and no hold.
 */
export function appSwitchHold(
  home: string,
  now = Date.now(),
  audit?: (event: string, fields?: Record<string, string>) => void,
): { at: number; firstAt?: number } | null {
  const path = join(home, MAIN_SWITCH_FILE)
  const f = readSmallFile(path, 128)
  if (f.kind !== 'data' || f.text.trim() !== APP_HOLD_WORD) return null
  try {
    const at = lstatSync(path).mtimeMs
    if (stampAge(at, now) === 'future') {
      futureOnce(MAIN_SWITCH_FILE, at, audit)
      return null
    }
    return { at, ...firstOf(home, at, now, audit) }
  } catch {
    return null
  }
}
function firstOf(
  home: string,
  at: number,
  now: number,
  audit?: (event: string, fields?: Record<string, string>) => void,
): { firstAt?: number } {
  const path = join(home, MAIN_SWITCH_FIRST_FILE)
  const f = readSmallFile(path, 32)
  if (f.kind !== 'data' || !/^\d{1,15}$/.test(f.text.trim())) return {}
  try {
    if (lstatSync(path).mtimeMs < at - MAIN_SWITCH_MAX_AGE_MS) return {} // left by an earlier switch
  } catch {
    return {}
  }
  const named = Number(f.text.trim())
  if (named - now > STAMP_FUTURE_SLACK_MS) {
    futureOnce(MAIN_SWITCH_FIRST_FILE, named, audit)
    return {}
  }
  return named > now ? {} : { firstAt: named }
}

/** Is the app's hold standing, and has it run past the cap? `capped` is the hold's first time when it is fresh but older than the cap. */
export type MainSwitchState = { pending: boolean; capped?: number }

/** The hold names the supervisor that wrote it and when. A hold from a supervisor that is gone (a crash never released it),
 * one nobody has written again within the bound, or one in an unknown shape, does not count.
 * `appLock`: on a Mac, whether the app's agent lock is held now (the caller asks; undefined = cannot tell). */
export function mainSwitchPending(
  home: string,
  now = Date.now(),
  macApp = process.platform === 'darwin',
  appLock?: boolean,
  audit?: (event: string, fields?: Record<string, string>) => void,
) {
  return mainSwitchState(home, now, macApp, appLock, audit).pending
}
/** `mainSwitchPending` and, for the app's hold, whether the cap released it (so the caller can tell the owner once). */
export function mainSwitchState(
  home: string,
  now = Date.now(),
  macApp = process.platform === 'darwin',
  appLock?: boolean,
  audit?: (event: string, fields?: Record<string, string>) => void,
): MainSwitchState {
  // a Mac only: the app's own hold counts while it is fresh, and, with the app's lock held (the app runs and rewrites it), up to a
  // longer bound: a slow stop must not let the bridge deliver into a pane that is being stopped. The longer bound is measured from the
  // hold's FIRST time (the app carries it across its rewrites), else from the file's time (the older format).
  const app = macApp ? appSwitchHold(home, now, audit) : null
  if (app) {
    const fresh = now - app.at <= (appLock === true ? APP_HOLD_LOCKED_MAX_AGE_MS : MAIN_SWITCH_MAX_AGE_MS)
    if (!fresh) return { pending: false }
    if (app.firstAt !== undefined && now - app.firstAt > APP_HOLD_CAP_MS) return { pending: false, capped: app.firstAt }
    return { pending: true }
  }
  const pending = legacyHoldPending(home, now, audit)
  return { pending }
}
function legacyHoldPending(
  home: string,
  now: number,
  audit?: (event: string, fields?: Record<string, string>) => void,
): boolean {
  const f = readSmallFile(join(home, MAIN_SWITCH_FILE), 128)
  if (f.kind !== 'data') return false
  let hold: { pid?: unknown; at?: unknown }
  try {
    hold = JSON.parse(f.text)
  } catch {
    return false
  }
  if (typeof hold?.pid !== 'number' || !Number.isInteger(hold.pid) || hold.pid <= 0) return false
  if (typeof hold.at !== 'number' || now - hold.at > MAIN_SWITCH_MAX_AGE_MS) return false
  if (hold.at - now > STAMP_FUTURE_SLACK_MS) {
    futureOnce(MAIN_SWITCH_FILE, hold.at, audit)
    return false
  }
  return pidAlive(hold.pid)
}
export function holdMainInbound(home: string, hold: boolean, now = Date.now()) {
  const path = join(home, MAIN_SWITCH_FILE)
  if (hold) return writeFileAtomic(path, JSON.stringify({ pid: process.pid, at: now }))
  // only a hold that is ours, or one whose writer is gone: the app's word, or a live supervisor's hold, is never removed here
  const f = readSmallFile(path, 128)
  if (f.kind !== 'data') return
  try {
    const pid = (JSON.parse(f.text) as { pid?: unknown } | null)?.pid
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && (pid === process.pid || !pidAlive(pid)))
      removeFile(path)
  } catch {
    // the app's word (not JSON) or anything unknown stays
  }
}

/** A worker may itself be named main. Keep Main's own trace, limits and ledger in its own directory. */
export const mainSessionHome = (home: string) => join(home, 'threads', 'main-session')

export function sdkMainState(
  home: string,
  now: number,
): { epoch?: string; rewind?: true; state: SessionStateT; tasks: boolean; moved: boolean } | undefined {
  const live = readJsonFile<{
    session?: string
    at?: number
    epoch?: string
    rewind?: boolean
    busy?: boolean
    tasks?: number
    moved?: number
    movedThread?: string
    model?: unknown
    effort?: unknown
  }>(join(home, MAIN_LIVE_FILE))
  if (
    typeof live?.session !== 'string' ||
    !live.session ||
    live.session.length > 64 ||
    typeof live.at !== 'number' ||
    stampAge(live.at, now) !== 'fresh'
  )
    return
  const epoch = typeof live.epoch === 'string' && live.epoch.length === 36 ? live.epoch : undefined
  const context = mainContext(home, live.session, now)
  // idle with live background tasks (the host's count): `stop` is listed beside `compact`; an app that shows Stop only for a busy turn still hides it
  // a command the host moved to the background still runs while no turn does (#1660): busy under a turn id of its own form
  const moved = epoch && !live.busy && typeof live.moved === 'number' && live.moved > 0
  const bg = epoch && !live.busy && !moved && typeof live.tasks === 'number' && live.tasks > 0
  const busy = live.busy === true || moved === true
  const turnId = epoch && busy ? (moved ? movedTurnId(epoch) : epoch) : undefined
  const turnThread = !epoch
    ? undefined
    : moved
      ? typeof live.movedThread === 'string' && live.movedThread.length <= 64
        ? live.movedThread
        : undefined
      : live.busy
        ? readMainTurnThread(home, epoch)
        : undefined
  return {
    ...(epoch ? { epoch } : {}),
    ...(live.rewind === true ? { rewind: true as const } : {}),
    // the host says background tasks are live (its tracker): what an idle Stop stops
    tasks: bg === true,
    moved: moved === true,
    state: {
      session_id: live.session,
      scope: 'main',
      source: 'hooks',
      capabilities: epoch ? (busy ? ['stop'] : bg ? ['compact', 'stop'] : ['compact']) : [],
      busy,
      ...(turnId ? { turn_id: turnId } : {}),
      ...(turnThread ? { turn_thread_id: turnThread } : {}),
      // what Main runs now, for the app's model and effort button; an older host writes neither
      ...(typeof live.model === 'string' && /^\S{1,80}$/.test(live.model) ? { model: { id: live.model } } : {}),
      ...(typeof live.effort === 'string' && /^[a-z]{1,16}$/.test(live.effort) ? { effort: live.effort } : {}),
      surfaces: [],
      rate_limits: [],
      ...(context ? { context } : {}),
      at: new Date(live.at).toISOString(),
    },
  }
}

/**
 * What Main's own messages say of its context (the SDK host writes MAIN_CONTEXT_FILE, sdk-thread/context-meter.ts), for the session the live file
 * names; undefined for none, another session's, or a bad shape. Main on the SDK has no mod or statusline to say it. The window is the result's
 * when it fits the reading, else 200k, or 1M for a reading above 200k (the guess a thread's meter makes without a model name).
 */
export function mainContext(home: string, session: string, now: number): SessionStateT['context'] {
  const f = readJsonFile<Partial<SdkContextFile>>(join(home, MAIN_CONTEXT_FILE))
  if (
    f?.v !== 1 ||
    f.session_id !== session ||
    typeof f.tokens !== 'number' ||
    !Number.isFinite(f.tokens) ||
    f.tokens < 0 ||
    typeof f.at !== 'number' ||
    f.at - now > 60_000
  )
    return undefined
  const window =
    typeof f.window === 'number' && f.window >= f.tokens && f.window >= 1000 ? f.window : windowFor(undefined, f.tokens)
  return { tokens: f.tokens, window, percent: Math.min(100, Math.round((f.tokens / window) * 1000) / 10) }
}

/** A live mod can still report context, inventory capabilities and model. Only the SDK host knows the interruptible turn. */
export function withSdkMainTurn(mod: SessionStateT | undefined, sdk: SessionStateT | undefined) {
  if (!sdk) return mod
  if (!mod || mod.session_id !== sdk.session_id) return sdk
  const { turn_id: _turn, turn_thread_id: _thread, ...rest } = mod
  return {
    ...rest,
    scope: 'main' as const, // its turn is the SDK host's, whatever the mod says of itself
    ...(sdk.turn_id ? { turn_id: sdk.turn_id } : {}),
    ...(sdk.turn_thread_id ? { turn_thread_id: sdk.turn_thread_id } : {}),
    busy: sdk.busy === true,
    capabilities: [...mod.capabilities.filter((c) => c !== 'stop' && c !== 'compact'), ...sdk.capabilities],
  }
}
