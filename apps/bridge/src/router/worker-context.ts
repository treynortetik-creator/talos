// What a thread's own session (a worker) has in its context, for the app's chip and Session panel (docs/OPTION-C.md 9.3).
// The numbers come from the worker's own transcript, `<Claude config dir>/projects/<folder>/<session id>.jsonl`, which
// Claude Code appends to with every model reply: the last main-chain reply's `usage` is what that call put in the window
// (input + cache creation + cache read, the same sum Claude Code's status line uses for `used_percentage`). So a reading is
// as fresh as the worker's last reply, and it is read when the hub polls (every 10 s). The window is not in the transcript. It
// comes from the worker's own status line, which reports the true size and which the recorder writes to
// `workers/<thread>/context.json` (protocol usage-readings.ts): that size is used when the file is for this session's id, is not
// from the future, is a plain file of sane size, and holds the reading (`tokens <= window`). A model that runs 1M under a plain
// name is right that way, with no list of names. When there is no such file (the session has not had a status line yet, or this
// Mac's app predates the recorder's window), the window is guessed: `[1m]` in the worker's model means 1M, anything else is
// 200k, and a reading above 200k proves the window is 1M (this errs high, never low). The transcript's own model id never
// carries `[1m]`, so the model comes from how the worker was LAUNCHED:
// an explicit model is passed as `--model` (WorkerSpec.swift `args += ["--model", ...]`), but `inherit` and `default` pass
// none, so Claude Code takes `model` from its settings files: the thread folder's `.claude/settings.local.json` and
// `.claude/settings.json`, then `<Claude config dir>/settings.json` (the worker's own `--settings` file sets no model). Main's
// LIVE `/model` is never used: main can switch to 1M while the worker stays on its launch model. A parked worker keeps its
// file, so its last reading stays.
//
// KNOWN LIMITATION: `/clear` typed in a worker's pane starts a new session id that workers.json never learns, so the chip
// keeps the reading from before the clear until the worker is restarted. Its window stays right too: after the clear the status
// line rewrites context.json under the NEW session id, which is not the one workers.json names, so the last good window of the
// named session is saved beside context.json and used while
// the file names another one. Falling back to "the newest file in the folder" is
// not an option: the agent folder is shared with main, so the newest file may be main's.
//
// A transcript that is missing or does not read gives a state with no
// `context`, never an error, and never main's numbers. The state is sent as a scoped `session.state` (SessionState.scope),
// which only a relay that lists `thread-sessions/1` is sent: an older app's strict SessionState refuses `scope`.
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import {
  CONTEXT_WINDOW_MAX,
  CONTEXT_WINDOW_MIN,
  MAX_THREAD_SESSION_STATES,
  type SessionStateT,
  USAGE_FILE_MAX_BYTES,
  USAGE_FUTURE_SKEW_MS,
  type WorkersFileT,
  windowFromContextFile,
  workerContextPath,
} from '@talos-app/protocol'
import { claudeConfigDir } from '../claude-dir.ts'
import { readJsonFile, regularText, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { realFileSync } from '../real-file.ts'
import { isCompacting, SDK_CONTEXT_FILE, type SdkContextFile, sdkContextPath } from '../sdk-thread/context-meter.ts'
import { workerDir } from '../worker/files.ts'

/** Read this much of the end of a transcript first, then this much if no reply was in it (one tool result can be huge). */
const TAIL_BYTES = [256 * 1024, 4 * 1024 * 1024] as const
export const DEFAULT_WINDOW = 200_000
export const LONG_WINDOW = 1_000_000
/** A session whose transcript is not where its folder name says (a long path is named differently) is looked for at most this often. */
const FIND_EVERY_MS = 60_000

/** Claude Code names a project folder after the working folder with every character that is not a letter or digit as `-`. */
export const projectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9]/g, '-')
export const transcriptPath = (claudeDir: string, cwd: string, sessionId: string): string =>
  join(claudeDir, 'projects', projectSlug(cwd), `${sessionId}.jsonl`)

export type ContextReading = { tokens: number; at: string | undefined }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

/** The reading in one transcript line, or undefined when the line is not a main-chain model reply with a usage. */
function readingOf(line: string): ContextReading | undefined {
  let row: unknown
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObj(row) || row.type !== 'assistant' || row.isSidechain === true || row.isApiErrorMessage === true)
    return undefined
  const msg = row.message
  if (!isObj(msg) || msg.model === '<synthetic>' || !isObj(msg.usage)) return undefined
  const u = msg.usage
  const input = count(u.input_tokens)
  if (input === undefined) return undefined
  const tokens = Math.round(
    input + (count(u.cache_creation_input_tokens) ?? 0) + (count(u.cache_read_input_tokens) ?? 0),
  )
  const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN
  return { tokens, at: Number.isFinite(ts) ? new Date(ts).toISOString() : undefined }
}

/** The last main-chain reply's context in the transcript at `path`; undefined when there is no file or no reply in its end. */
export function readLastContext(path: string): ContextReading | undefined {
  let fd: number
  try {
    fd = openSync(path, 'r')
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    for (const want of TAIL_BYTES) {
      const len = Math.min(size, want)
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, size - len)
      const lines = buf.toString('utf8').split('\n')
      if (size > len) lines.shift() // starts mid-line
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]
        const r = line ? readingOf(line) : undefined
        if (r) return r
      }
      if (size <= len) break
    }
    return undefined
  } catch {
    return undefined
  } finally {
    closeSync(fd)
  }
}

/** The `model` string of the first settings file that sets one, in Claude Code's order (local, project, then user). */
export function configuredModel(claudeDir: string, cwd: string): string | undefined {
  for (const f of [
    join(cwd, '.claude', 'settings.local.json'),
    join(cwd, '.claude', 'settings.json'),
    join(claudeDir, 'settings.json'),
  ]) {
    try {
      const m = (JSON.parse(regularText(f) ?? '') as { model?: unknown }).model
      if (typeof m === 'string' && m) return m
    } catch {
      // missing or not JSON: Claude Code skips it too
    }
  }
  return undefined
}

/** The model a worker was launched with: its own when it has one, else whatever Claude Code reads from settings. */
export function launchModel(claudeDir: string, cwd: string, model: string | undefined): string | undefined {
  return model && model !== 'inherit' && model !== 'default' ? model : configuredModel(claudeDir, cwd)
}

/** Claude Code's config folder, or undefined when `CLAUDE_CONFIG_DIR` is not an absolute path (Claude Code itself is unusable then: nothing to read). */
export function safeClaudeDir(userHome: string, configured?: string): string | undefined {
  try {
    return claudeConfigDir(userHome, configured)
  } catch {
    return undefined
  }
}

const ASKED_WINDOW_FILE = 'asked-window.json'

type Entry = WorkersFileT['threads'][string]
/** What a kept window was read under: the status line's window, the launch model and the "compact at" point. A change of any makes it stale. */
const underOf = (e: Entry, status: unknown) =>
  JSON.stringify([status ?? null, e.launched?.model ?? e.model ?? null, e.launched?.compact_window ?? null])

/** A terminal chat's own `/context` named this window for this session: kept (also across a restart) because the status line says the model's 1M, not where Claude compacts. */
export function keepAskedWindow(home: string, thread: string, e: Entry, window: number): void {
  const status = readJsonFile<{ window?: unknown } | null>(workerContextPath(home, thread))?.window
  if (e.session_id && window >= CONTEXT_WINDOW_MIN && window <= CONTEXT_WINDOW_MAX)
    writeJsonAtomic(join(workerDir(home, thread), ASKED_WINDOW_FILE), {
      session_id: e.session_id,
      window,
      under: underOf(e, status),
    })
}

/** The kept window when it is for this session and was read under what the chat has now; never for an SDK thread. */
function askedWindow(home: string, thread: string, e: Entry, status: number | undefined): number | undefined {
  if (e.runtime === 'sdk') return undefined
  const k = readJsonFile<{ session_id?: unknown; window?: unknown; under?: unknown } | null>(
    join(workerDir(home, thread), ASKED_WINDOW_FILE),
  )
  const w = k?.window
  const fits = typeof w === 'number' && w >= CONTEXT_WINDOW_MIN && w <= CONTEXT_WINDOW_MAX
  return fits && k?.session_id === e.session_id && k.under === underOf(e, status) ? w : undefined
}

export function windowFor(model: string | undefined, tokens: number): number {
  if (model && /\[1m\]/i.test(model)) return LONG_WINDOW
  return tokens > DEFAULT_WINDOW ? LONG_WINDOW : DEFAULT_WINDOW
}

// `projects/<any folder>/<session id>.jsonl`: the id is a UUID, so at most one folder holds it.
export function findTranscript(claudeDir: string, sessionId: string): string | undefined {
  try {
    for (const d of readdirSync(join(claudeDir, 'projects'))) {
      const p = join(claudeDir, 'projects', d, `${sessionId}.jsonl`)
      if (statKey(p)) return p
    }
  } catch {
    // no projects folder yet
  }
  return undefined
}

/**
 * `path` resolved (every link followed) when it is a file under `<claudeDir>/projects`, else undefined: for a path that came from
 * outside this process. The projects folder may itself be a link.
 */
export function pathInProjects(claudeDir: string, path: string): string | undefined {
  try {
    const found = realFileSync(path)
    return found.startsWith(`${realFileSync(join(claudeDir, 'projects'))}${sep}`) ? found : undefined
  } catch {
    return undefined
  }
}

type Cached = { key: string; reading: ContextReading | undefined }
type Found = { session: string; path: string | undefined; at: number }
/** What one context.json said for the session workers.json named when it was read: a window, or that it names another session. */
type KeptWindow = { session_id: string; window: number; at: unknown; mtimeMs: number }
/** sdk-context.json: the figures for this session, and the window, which stands alone between a compaction and the next reply. */
type OwnReading = { file?: SdkContextFile; window?: number }
type CachedWindow = { checkedAt: number; key: string; window: number | undefined; other: boolean }

export class WorkerContextFeed {
  private sent = new Map<string, string>()
  private cache = new Map<string, Cached>()
  private found = new Map<string, Found>()
  private windows = new Map<string, CachedWindow>()
  private own = new Map<string, { key: string } & OwnReading>()
  /** The last good window per thread, for the session id it was reported for (see the KNOWN LIMITATION above). */
  private kept = new Map<string, KeptWindow>()

  constructor(
    private readonly o: {
      /** Claude Code's config folder; undefined when it cannot be known (nothing is read). */
      claudeDir: () => string | undefined
      /** The Talos home, where `workers/<thread>/context.json` lives. */
      talosHome: string
      now?: () => number
      /** The thread a session's running turn answers, when the owner's message started it (WorkerStore.turnThread). */
      turnThread?: (thread: string, lastTurnEnd: number) => string | undefined
    },
  ) {}

  /** Forget what was sent, so the next tick sends every state again (after `ready`). */
  reset(): void {
    this.sent.clear()
  }

  /** Sends the scoped state of each dedicated thread that has a session, once per change. */
  tick(file: WorkersFileT | null, dedicated: (thread: string) => boolean, send: (state: SessionStateT) => void): void {
    const claudeDir = this.o.claudeDir()
    if (!file || !claudeDir) return
    const live = new Set<string>()
    for (const [thread, e] of Object.entries(file.threads)) {
      if (!dedicated(thread) || !e.session_id) continue
      if (live.size >= MAX_THREAD_SESSION_STATES) break
      live.add(thread)
      const path = this.pathOf(thread, claudeDir, e.cwd, e.session_id)
      const fromTranscript = path ? this.read(thread, path) : undefined
      // an SDK thread's own messages (sdk-thread/context-meter.ts) count too: the newer of the two wins, the messages on a tie
      const { file: own, window: ownWindow } = e.runtime === 'sdk' ? this.readOwn(thread, e.session_id) : {}
      const useOwn = own !== undefined && (!fromTranscript?.at || Date.parse(fromTranscript.at) <= own.at)
      const reading: ContextReading | undefined = useOwn
        ? { tokens: own.tokens, at: new Date(own.at).toISOString() }
        : fromTranscript
      const state: SessionStateT = {
        session_id: e.session_id,
        scope: { thread_id: thread },
        source: 'hooks',
        // `compact`: a typed /compact reaches this session. `stop`: only the SDK runner's, which the owner's Stop reaches (session/sdk-stop.ts)
        capabilities: e.runtime === 'sdk' ? ['stop', 'compact'] : ['compact'],
        rate_limits: [], // the plan's limits are one pool: main's state carries the newest reading of any session (usage-pool.ts)
        surfaces: [],
        at: reading?.at ?? e.started_at ?? e.last_turn_at ?? new Date(0).toISOString(),
      }
      if (e.runtime === 'sdk' && e.state === 'busy') {
        state.busy = true
        if (e.turn_started_at) state.turn_id = e.turn_started_at // the turn a Stop names
        const answers = this.o.turnThread?.(thread, Date.parse(e.last_turn_at ?? '') || 0)
        if (answers) state.turn_thread_id = answers
        const now = (this.o.now ?? Date.now)()
        if (isCompacting(sdkContextPath(this.o.talosHome, thread), e.session_id, now)) state.compacting = true
      }
      if (reading) {
        const status = this.reportedWindow(thread, e.session_id)
        const reported = askedWindow(this.o.talosHome, thread, e, status) ?? ownWindow ?? status
        // the guess comes last: tokens above the kept window try the status line's before it
        const window =
          [reported, status].find((w) => w !== undefined && reading.tokens <= w) ??
          windowFor(launchModel(claudeDir, e.cwd, e.model), reading.tokens)
        state.context = {
          tokens: reading.tokens,
          window,
          percent: Math.min(100, Math.round((reading.tokens / window) * 100)), // whole, as /context rounds it
        }
      }
      const key = JSON.stringify(state)
      if (this.sent.get(thread) === key) continue
      this.sent.set(thread, key)
      send(state)
    }
    // a thread that is gone (deleted, switched back to shared, no session) leaves nothing behind
    for (const thread of this.sent.keys()) if (!live.has(thread)) removeFile(this.keptPath(thread))
    for (const m of [this.sent, this.cache, this.found, this.windows, this.kept, this.own])
      for (const t of [...m.keys()]) if (!live.has(t)) m.delete(t)
  }

  /** The transcript's path: where the folder name says, else (lazily, on a miss) wherever that session id lives; the folder found is remembered. */
  private pathOf(thread: string, claudeDir: string, cwd: string, sessionId: string): string | undefined {
    const direct = transcriptPath(claudeDir, cwd, sessionId)
    if (statKey(direct)) return direct
    const now = (this.o.now ?? Date.now)()
    const hit = this.found.get(thread)
    if (hit && hit.session === sessionId) {
      if (hit.path && statKey(hit.path)) return hit.path
      if (now - hit.at < FIND_EVERY_MS) return undefined
    }
    const path = findTranscript(claudeDir, sessionId)
    this.found.set(thread, { session: sessionId, path, at: now })
    return path
  }

  /**
   * The window the thread's status line reported, or undefined (no file, another session's and none kept, from the future, not a
   * plain file, too big, not JSON, a bad size). A file that does not hold is never an error: the meter falls back to its guess.
   * Cached by the file's inode, size and time, so an unchanged file costs one stat; a refusal for a time ahead of the clock is not
   * cached (the clock may be corrected with the file unchanged). A file that names another session (after `/clear`) gives the last
   * good window kept for THIS session, if any.
   */
  private reportedWindow(thread: string, sessionId: string): number | undefined {
    const r = this.readWindowFile(thread, sessionId)
    if (!r.other) return r.window
    const kept = this.kept.get(thread) ?? this.restoreWindow(thread)
    if (!kept) return undefined
    const checked = windowFromContextFile(kept, {
      sessionId,
      nowMs: (this.o.now ?? Date.now)(),
      mtimeMs: kept.mtimeMs,
    })
    return checked.ok ? checked.window : undefined
  }

  private keptPath(thread: string): string {
    return `${workerContextPath(this.o.talosHome, thread)}.last-good`
  }

  private restoreWindow(thread: string): KeptWindow | undefined {
    const path = this.keptPath(thread)
    try {
      const st = lstatSync(path)
      if (!st.isFile() || st.size > USAGE_FILE_MAX_BYTES) return undefined
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      if (!raw || !Number.isFinite(raw.mtimeMs)) return undefined
      this.kept.set(thread, raw)
      return raw
    } catch {
      return undefined
    }
  }

  private readWindowFile(thread: string, sessionId: string): CachedWindow {
    const now = (this.o.now ?? Date.now)()
    const none = { checkedAt: now, key: '', window: undefined, other: false }
    const path = workerContextPath(this.o.talosHome, thread)
    let st: ReturnType<typeof lstatSync>
    try {
      st = lstatSync(path)
    } catch {
      this.windows.delete(thread)
      return none
    }
    const key = `${sessionId}:${st.ino}:${st.size}:${st.mtimeMs}`
    const hit = this.windows.get(thread)
    // A reading accepted at a later wall-clock time may now be too far in the future.
    if (hit && hit.key === key && now >= hit.checkedAt) return hit
    const out: CachedWindow = { checkedAt: now, key, window: undefined, other: false }
    let cache = true
    if (st.isFile() && st.size <= USAGE_FILE_MAX_BYTES) {
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8'))
        const r = windowFromContextFile(raw, {
          sessionId,
          nowMs: now,
          mtimeMs: st.mtimeMs,
        })
        if (r.ok) {
          out.window = r.window
          const kept = { session_id: sessionId, window: r.window, at: raw.at, mtimeMs: st.mtimeMs }
          this.kept.set(thread, kept)
          writeJsonAtomic(this.keptPath(thread), kept)
        } else if (r.reason === 'another session') out.other = true
        else if (r.reason === 'time ahead of the clock') cache = false
      } catch {
        // Unreadable input falls back. A failed cache write leaves the live reading available.
      }
    }
    if (cache) this.windows.set(thread, out)
    else this.windows.delete(thread)
    return out
  }

  /** The numbers the SDK runner took from its own messages for this session (sdk-context.json); no `file`: none, another session's, not a plain small file, a bad shape. */
  private readOwn(thread: string, sessionId: string): OwnReading {
    const path = join(this.o.talosHome, 'workers', thread, SDK_CONTEXT_FILE)
    const key = `${sessionId}:${statKey(path)}`
    const hit = this.own.get(thread)
    if (hit && hit.key === key) return hit
    const own: { key: string } & OwnReading = { key }
    try {
      const st = lstatSync(path)
      if (st.isFile() && st.size <= USAGE_FILE_MAX_BYTES) {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SdkContextFile> | null
        const now = (this.o.now ?? Date.now)()
        const w = raw?.window
        const fits = Number.isInteger(w) && Number(w) >= CONTEXT_WINDOW_MIN && Number(w) <= CONTEXT_WINDOW_MAX
        if (fits) own.window = w as number
        if (
          raw?.v === 1 &&
          raw.session_id === sessionId &&
          typeof raw.tokens === 'number' &&
          Number.isFinite(raw.tokens) &&
          raw.tokens >= 0 &&
          typeof raw.at === 'number' &&
          Number.isFinite(raw.at) &&
          raw.at <= now + USAGE_FUTURE_SKEW_MS &&
          (w === undefined || fits)
        )
          own.file = raw as SdkContextFile
      }
    } catch {
      // missing or not JSON: the transcript's reading stands
    }
    this.own.set(thread, own)
    return own
  }

  private read(thread: string, path: string): ContextReading | undefined {
    const stat = statKey(path)
    const hit = this.cache.get(thread)
    if (hit && hit.key === `${path}:${stat}`) return hit.reading
    const reading = stat ? readLastContext(path) : undefined
    this.cache.set(thread, { key: `${path}:${stat}`, reading })
    return reading
  }
}

function statKey(path: string): string {
  try {
    const s = statSync(path)
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return ''
  }
}
