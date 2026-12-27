// A long thread is compacted as it goes to sleep (the idle park, runner.ts), while Claude's prompt cache still holds it: the next message
// then reads a short history, not the whole one. Claude Code does this itself only after about 54 minutes, and a thread sleeps at 30.
// Nothing of it reaches the chat: the session state stays `idle`, no turn begins and the compaction's messages are not judged as one.
// A message that comes meanwhile ends the session as a park does (nothing is compacted) and a new one takes it.
// Not done for a thread with a compact point of its own (`compact_window`, or `--autocompact` in its start command; a general limit of
// Claude Code's does not count), nor where compacting is switched off (switchedOff below).
//
// The size: with Claude's published prices (platform.claude.com/docs/en/about-claude/pricing; Opus 5.6 and Sonnet 5.6 have the same
// ratios: 1-hour cache write 2x, read 0.05x, output 5x the input price) and, as estimates, 30k tokens left after compacting and an 8k
// summary, compacting C tokens costs C*0.05 + 8k*5 and saves (C - 30k)*2 on a next message that comes after the cache is gone. That pays
// from about 50k; when half of the next messages come within the hour (they then only lose the 30k*2), from about 105k.
import { readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { smallText } from '../fsutil.ts'
import { envOn } from '../supervisor/worker-policy.ts'
import { sessionSettingsFolders } from '../worker/project-settings.ts'
import { holdsBackground, reportDue } from './background-tasks.ts'
import { MANAGED_SETTINGS, SDK_SETTINGS_MAX_BYTES, userSettingsPath } from './checks.ts'
import { replyTokens } from './context-meter.ts'
import { userText } from './input.ts'
import type { SdkMessage, SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'

export const SLEEP_COMPACT_MIN_TOKENS = 150_000
/** The cache holds an hour from the last request (code.claude.com/docs/en/prompt-caching); the summary's request must start well inside it. */
export const SLEEP_COMPACT_CACHE_MS = 50 * 60_000
/** A compaction that has not ended by then is given up: the session parks as it was. */
export const SLEEP_COMPACT_WAIT_MS = 5 * 60_000
export const SLEEP_COMPACT_LINE =
  '/compact End the summary with this line: "Older details of this chat can be looked up with search_messages."'
// the runner takes its idle pieces from here (it has no room for another import line)
export { armIdleTimer, noteBackgroundTasks, runningWork, workChanged } from './background-tasks.ts'
export { wakesForWork, withLostWork } from './lost-work.ts'

/** A plan window this full is "nearly reached". */
const NEARLY = 0.8

/** What settings the session was started with: its child's environment and flags, and the settings text Talos passes it. */
type Place = {
  env: Record<string, string | undefined>
  cwd: string
  args?: Record<string, string | null> | undefined
  given?: string
}
const places = new WeakMap<Rec, Place>()
/** Noted at each launch (session-launch.ts). */
export function noteSettingsPlace(
  rec: Rec,
  options: { env?: Place['env']; extraArgs?: Place['args'] },
  plan: { cwd: string; settingsJSON: string },
): void {
  places.set(rec, { env: options.env ?? {}, cwd: plan.cwd, args: options.extraArgs, given: plan.settingsJSON })
}

/** A managed settings file's drop-ins (checks.ts reads the same); a folder that cannot be listed is given as one unreadable file. */
function dropIns(managed: string): string[] {
  const dir = join(dirname(managed), 'managed-settings.d')
  try {
    const names = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    return names.map((name) => join(dir, name))
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [dir]
  }
}

/** Claude Code's variables that switch off idle compaction (code.claude.com/docs/en/env-vars). */
const OFF_VARS = ['DISABLE_AUTO_COMPACT', 'DISABLE_COMPACT']

type Settings = { idleCompaction?: unknown; autoCompactEnabled?: unknown; env?: Record<string, unknown> }

/** One source switches compacting off. */
function saysOff(set: Settings | null): boolean {
  const byEnv = OFF_VARS.some((name) => envOn(String(set?.env?.[name] ?? '')))
  return byEnv || set?.idleCompaction === false || set?.autoCompactEnabled === false
}

/**
 * The session's environment, the settings given to it, or the person's, the folder's or a managed settings file switches compacting
 * off. A file that cannot be read counts as off; an empty one is no settings.
 */
export function switchedOff(place: Place): boolean {
  const found = sessionSettingsFolders(place.cwd, place.cwd)
  if ('problem' in found) return true
  const inFolders = found.folders.flatMap(({ folder }) =>
    ['settings.json', 'settings.local.json'].map((name) => join(folder, '.claude', name)),
  )
  const managed = MANAGED_SETTINGS.flatMap((path) => [path, ...dropIns(path)])
  const flag = place.args?.['managed-settings']?.trim()
  const inline = flag?.startsWith('{') ? flag : undefined
  const flagFile = flag && !inline ? resolve(place.cwd, flag) : null
  const read = (text: () => string | null): boolean => {
    try {
      const said = text()
      return said?.trim() !== '' && saysOff(JSON.parse(said ?? '') as Settings | null)
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ENOENT'
    }
  }
  const given = [place.given, inline].filter((text) => text !== undefined)
  const files = [userSettingsPath(place.env), ...inFolders, ...managed, flagFile].filter((path) => path !== null)
  return (
    saysOff({ env: place.env }) ||
    given.some((text) => read(() => text)) ||
    files.some((path) => read(() => smallText(path, SDK_SETTINGS_MAX_BYTES)))
  )
}

export type SleepFacts = {
  /** A compact point of the thread's own (`compact_window` or `--autocompact`), or the thread's options cannot be read. */
  ownWindow: boolean
  /** Compacting is switched off in the settings, or they cannot be told. */
  off: boolean
  /** The context of the last reply this session's child gave; undefined: none, so nothing new since it started. */
  tokens: number | undefined
  /** The newest cache write of that child was the 1-hour kind. */
  hourCache: boolean
  /** Ms since that reply. */
  age: number
  planNearlyUsed: boolean
  /** A background task, its report still to come, or a job of the session's own (/loop). */
  working: boolean
  /** A message waits for the thread. */
  messageWaits: boolean
  /** An open card or question, a set wake or an unfinished job. */
  open: boolean
}

/** Why a thread that goes to sleep is not compacted first; null: it is. */
export function whyNotCompact(f: SleepFacts): string | null {
  if (f.ownWindow) return 'own_window'
  if (f.off) return 'turned_off'
  if (f.tokens === undefined) return 'nothing_new'
  if (f.tokens < SLEEP_COMPACT_MIN_TOKENS) return 'small'
  if (!f.hourCache || f.age >= SLEEP_COMPACT_CACHE_MS) return 'cache_gone'
  if (f.planNearlyUsed) return 'plan_limit'
  if (f.working) return 'working'
  if (f.messageWaits) return 'message'
  if (f.open) return 'open'
  return null
}

type Heard = { gen: number; tokens: number; at: number; hour: boolean }
type Run = { gen: number; tokens: number; ok: boolean }

export class SleepCompact {
  private readonly heard = new WeakMap<Rec, Heard>()
  private readonly running = new WeakMap<Rec, Run>()
  /** The plan's windows that are nearly or fully used (the account's, so of all threads), each until its reset (ms). */
  private readonly full = new Map<string, number>()

  constructor(private readonly d: { p: () => SdkThreadPort; park: (rec: Rec) => void }) {}

  private get p(): SdkThreadPort {
    return this.d.p()
  }

  /** Idle with nothing owed and not compacting: the idle time may start afresh. */
  rests(rec: Rec): boolean {
    return rec.state === 'idle' && !rec.owed && !this.active(rec)
  }

  /** This session's child is compacting now. */
  active(rec: Rec): boolean {
    return this.running.get(rec)?.gen === rec.gen
  }

  /** Something wants the session while it compacts: a message wakes it, in a new session, on the conversation as it was. */
  wake(rec: Rec): boolean {
    if (!this.active(rec)) return false
    rec.owed = true
    this.d.park(rec)
    return true
  }

  /**
   * One root message of any session. True: it belongs to a compaction, so the runner does nothing more with it (no turn begins, nothing
   * is said or judged); its result ends the session, done or failed.
   */
  frame(rec: Rec, m: SdkMessage): boolean {
    this.note(rec, m)
    if (!this.active(rec)) return false
    if (m.type !== 'result') return true
    const run = this.running.get(rec) as Run
    this.running.delete(rec)
    this.p.turnUsage?.(rec.id, m, null)
    this.p.audit('sdk_sleep_compact', { thread: rec.id, ok: String(run.ok), tokens: String(run.tokens) })
    this.d.park(rec)
    return true
  }

  /** The size of the context, the kind of cache, the plan's windows, and whether the history was cut. */
  private note(rec: Rec, m: SdkMessage): void {
    const now = this.p.clock.now()
    if (m.type === 'rate_limit_event') {
      this.noteLimit(m, now)
      return
    }
    const run = this.active(rec) ? this.running.get(rec) : undefined
    if (m.type === 'system' && m.subtype === 'compact_boundary') {
      this.heard.delete(rec)
      if (run) run.ok = true
      return
    }
    const tokens = run ? undefined : replyTokens(m)
    if (tokens === undefined) return
    const made = (m.message as { usage?: { cache_creation?: Record<string, unknown> } }).usage?.cache_creation
    const kept = this.heard.get(rec)
    const hour =
      Number(made?.ephemeral_1h_input_tokens) > 0 ||
      (!(Number(made?.ephemeral_5m_input_tokens) > 0) && kept?.gen === rec.gen && kept.hour)
    this.heard.set(rec, { gen: rec.gen, tokens, at: now, hour })
  }

  private noteLimit(m: SdkMessage, now: number): void {
    const i = (m.rate_limit_info ?? {}) as Record<string, unknown>
    const kind = String(i.rateLimitType ?? '')
    const near =
      i.status === 'rejected' ||
      i.status === 'allowed_warning' ||
      i.isUsingOverage === true ||
      Number(i.utilization) >= NEARLY
    if (!near) this.full.delete(kind)
    else this.full.set(kind, typeof i.resetsAt === 'number' ? i.resetsAt * 1000 : now + 5 * 3_600_000)
  }

  /** The idle park: a long thread is compacted first, any other parks at once (the table above). */
  sleep(rec: Rec, thread: WorkerThread | undefined, draining: boolean): void {
    const heard = this.heard.get(rec)
    this.heard.delete(rec) // one try for what was said: the next needs a new reply
    const now = this.p.clock.now()
    const tokens = heard?.gen === rec.gen ? heard.tokens : undefined
    const place = places.get(rec)
    const why = whyNotCompact({
      ownWindow:
        thread?.compactWindow != null ||
        !!thread?.optsUnread?.some((field) => field === 'session_opts' || field === 'compact_window') ||
        place?.args?.autocompact !== undefined,
      off: !place || switchedOff(place),
      tokens,
      hourCache: heard?.hour === true,
      age: now - (heard?.at ?? 0),
      planNearlyUsed: [...this.full.values()].some((until) => until > now),
      working: rec.hasCrons || holdsBackground(rec) || reportDue(rec, now),
      messageWaits: rec.owed || this.p.messageWaits?.(rec.id) === true,
      open: this.p.holdsOpen?.(rec.id) === true,
    })
    if (draining || why !== null || !rec.input || rec.input.ended) {
      this.d.park(rec)
      return
    }
    this.running.set(rec, { gen: rec.gen, tokens: tokens as number, ok: false })
    rec.input.push(userText(SLEEP_COMPACT_LINE))
    rec.idleTimer = this.p.clock.setTimeout(() => this.d.park(rec), SLEEP_COMPACT_WAIT_MS)
  }
}
