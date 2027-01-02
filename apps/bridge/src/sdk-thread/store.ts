// The SDK runner's own file, `<home>/sdk-workers.json`: the entries of the threads whose runtime is `sdk`, in the shape of a
// workers.json entry (with `runtime: 'sdk'`), 0600, written atomically by the runner and by nothing else. workers.json is not
// shared: the supervisor (the Swift one on a Mac) publishes it whole and would drop another writer's keys, and two writers would
// race. A thread is in exactly one of the two files while its config says so (the reader overlays this file only for threads whose
// runtime is `sdk` now, worker/files.ts); an entry is deleted when the runner hands the thread over to the pane engine. The
// runner-side fields (the pointer owed, the child's start time) ride in the entry as flat keys; the hub's schema strips them.
//
// A file that cannot be read is never written over: a torn file, or an entry that does not parse, is reported (`unreadable`) and the
// runner holds those threads until ownership is known; every other thread's entry is kept as it is.
import { readFileSync } from 'node:fs'
import { ThreadId, Ulid, WorkerEntry } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { sdkWorkersPath } from '../worker/files.ts'
import type { McpSkip } from './mcp-stall.ts'
import type { RewindResult, SdkStore, StoredSdk } from './port.ts'
import type { Conversation } from './rec.ts'
import { readTurn } from './rerun.ts'

type Raw = { v?: number; threads?: Record<string, Record<string, unknown>> }
type Read = { kind: 'absent' } | { kind: 'torn' } | { kind: 'ok'; raw: Raw }

/** The file as it is: not there, torn (there but not a registry), or its JSON. */
function readState(home: string): Read {
  let text: string
  try {
    text = readFileSync(sdkWorkersPath(home), 'utf8')
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'torn' }
  }
  try {
    const raw = JSON.parse(text) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'torn' }
    const t = (raw as Raw).threads
    if (t !== undefined && (!t || typeof t !== 'object' || Array.isArray(t))) return { kind: 'torn' }
    return { kind: 'ok', raw: raw as Raw }
  } catch {
    return { kind: 'torn' }
  }
}

/** The file's JSON; `{}` when there is none or it cannot be read (nothing here ever writes from this). */
export function readSdkWorkersRaw(home: string): Raw {
  const r = readState(home)
  return r.kind === 'ok' ? r.raw : {}
}

/** The ids of the threads this file holds: a thread is in exactly one of workers.json and this. */
export function sdkThreadIds(home: string): string[] {
  const t = readSdkWorkersRaw(home).threads
  return t && typeof t === 'object' ? Object.keys(t).filter((id) => ThreadId.safeParse(id).success) : []
}

const parses = (raw: unknown) => WorkerEntry.safeParse({ ...(raw as object), runtime: 'sdk' })

function parseRewindResult(value: unknown): RewindResult | undefined {
  const result = value as Partial<RewindResult> | null
  if (
    result &&
    typeof result.id === 'string' &&
    Ulid.safeParse(result.id).success &&
    typeof result.ok === 'boolean' &&
    typeof result.text === 'string'
  )
    return { id: result.id, ok: result.ok, text: result.text }
}

const MovedFrom = WorkerEntry.pick({ session_id: true, previous_ids: true, cwd: true, launched: true })

/** The conversation a folder change left; one that does not read whole is none, and the entry stands as it is. */
function parseMovedFrom(value: unknown): Conversation | null {
  const r = MovedFrom.safeParse(value)
  const folderUnknown = (value as { folderUnknown?: unknown } | null)?.folderUnknown === true
  if (!r.success || r.data.session_id === null) return null
  const agent = (value as { agent?: unknown }).agent
  return {
    ...r.data,
    session_id: r.data.session_id,
    launched: r.data.launched, // named even when absent
    folderUnknown,
    ...(typeof agent === 'string' ? { agent } : {}),
  }
}

export function readRewindResult(home: string, threadId: string): RewindResult | undefined {
  return parseRewindResult(readSdkWorkersRaw(home).threads?.[threadId]?.sdk_rewind_result)
}

/** One that does not read whole is none: the next start tries every server. */
function parseMcpSkip(value: unknown): McpSkip | null {
  const v = value as Partial<McpSkip> | null | undefined
  const whole = typeof v?.at === 'number' && typeof v.key === 'string' && Array.isArray(v.names)
  return whole && (v.names as unknown[]).every((n) => typeof n === 'string') ? (v as McpSkip) : null
}

/** One entry as the runner keeps it; null when it does not parse. */
function storedFrom(raw: Record<string, unknown>): StoredSdk | null {
  const entry = parses(raw)
  if (!entry.success) return null
  const rewindResult = parseRewindResult(raw.sdk_rewind_result)
  const movedFrom = parseMovedFrom(raw.sdk_moved_from)
  const mcpSkip = parseMcpSkip(raw.sdk_mcp_skip)
  return {
    ...(rewindResult ? { rewindResult } : {}),
    entry: entry.data,
    ...(typeof raw.sdk_agent === 'string' ? { agent: raw.sdk_agent } : {}),
    owed: raw.sdk_owed === true,
    start: typeof raw.pane_start === 'string' ? raw.pane_start : null,
    switchingUntil: typeof raw.sdk_switching_until === 'number' ? raw.sdk_switching_until : null,
    ...(typeof raw.sdk_hold_since === 'number' ? { holdSince: raw.sdk_hold_since } : {}),
    ...(raw.sdk_start_cancelled === true ? { startCancelled: true as const } : {}),
    ...(typeof raw.sdk_message_at === 'number' ? { messageAt: raw.sdk_message_at } : {}),
    ...(raw.sdk_rerun_next === true ? { rerunNext: true } : {}),
    ...(typeof raw.sdk_rerun_of === 'string' ? { rerunOf: raw.sdk_rerun_of } : {}),
    ...(Array.isArray(raw.sdk_background)
      ? { background: raw.sdk_background.filter((n): n is string => typeof n === 'string') }
      : {}),
    ...(typeof raw.sdk_background_started_at === 'number'
      ? { backgroundStartedAt: raw.sdk_background_started_at }
      : {}),
    ...(typeof raw.sdk_limit_until === 'number' ? { limitUntil: raw.sdk_limit_until } : {}),
    ...(typeof raw.sdk_work_woke_at === 'number' ? { workWokeAt: raw.sdk_work_woke_at } : {}),
    ...(raw.sdk_reply_note === 'sent' || raw.sdk_reply_note === 'unsent' ? { replyNote: raw.sdk_reply_note } : {}),
    ...(raw.sdk_retryable === true ? { retryable: true as const } : {}),
    ...(typeof raw.sdk_failed_in === 'string' ? { failedIn: raw.sdk_failed_in } : {}),
    ...(raw.sdk_folder_unknown === true ? { folderUnknown: true as const } : {}),
    turn: readTurn(raw.sdk_turn),
    ...(movedFrom ? { movedFrom } : {}),
    ...(mcpSkip ? { mcpSkip } : {}),
  }
}

export function fileSdkStore(home: string): SdkStore {
  return {
    load() {
      const out: Record<string, StoredSdk> = {}
      const threads = readSdkWorkersRaw(home).threads
      if (!threads) return out
      for (const [id, raw] of Object.entries(threads)) {
        if (!ThreadId.safeParse(id).success || !raw) continue
        const saved = storedFrom(raw)
        if (saved) out[id] = saved
      }
      return out
    },
    read(id) {
      const s = readState(home)
      if (s.kind === 'torn') return 'unreadable'
      const threads = s.kind === 'ok' ? (s.raw.threads ?? {}) : {}
      if (!Object.hasOwn(threads, id)) return 'absent'
      return (threads[id] && storedFrom(threads[id])) || 'unreadable'
    },
    unreadable() {
      const s = readState(home)
      if (s.kind === 'torn') return { torn: true, ids: [] }
      const ids = Object.entries(s.kind === 'ok' ? (s.raw.threads ?? {}) : {})
        .filter(([id, raw]) => ThreadId.safeParse(id).success && !parses(raw).success)
        .map(([id]) => id)
      return { torn: false, ids }
    },
    save(id, s) {
      if (!ThreadId.safeParse(id).success) return false
      try {
        const state = readState(home)
        if (state.kind === 'torn') return false // never written over: the owner looks first
        const threads = { ...(state.kind === 'ok' ? (state.raw.threads ?? {}) : {}) }
        if (threads[id] !== undefined && !parses(threads[id]).success) return false // this thread's own entry is kept as it is
        threads[id] = {
          ...s.entry,
          ...(s.agent ? { sdk_agent: s.agent } : {}),
          ...(s.rewindResult ? { sdk_rewind_result: s.rewindResult } : {}),
          ...(s.reportedMode ? { sdk_reported_mode: s.reportedMode } : {}),
          ...(s.ownMode ? { sdk_own_mode: s.ownMode } : {}),
          ...(s.replyNote ? { sdk_reply_note: s.replyNote } : {}),
          ...(s.holdSince !== undefined ? { sdk_hold_since: s.holdSince } : {}),
          ...(s.messageAt !== undefined ? { sdk_message_at: s.messageAt } : {}),
          ...(s.owed ? { sdk_owed: true } : {}),
          ...(s.switchingUntil ? { sdk_switching_until: s.switchingUntil } : {}),
          ...(s.startCancelled ? { sdk_start_cancelled: true } : {}),
          ...(s.rerunNext ? { sdk_rerun_next: true } : {}),
          ...(s.rerunOf ? { sdk_rerun_of: s.rerunOf } : {}),
          ...(s.background?.length ? { sdk_background: s.background } : {}),
          ...(s.backgroundStartedAt !== undefined ? { sdk_background_started_at: s.backgroundStartedAt } : {}),
          ...(s.timers ? { sdk_timers: s.timers } : {}),
          ...(s.limitUntil !== undefined ? { sdk_limit_until: s.limitUntil } : {}),
          ...(s.workWokeAt !== undefined ? { sdk_work_woke_at: s.workWokeAt } : {}),
          ...(s.retryable ? { sdk_retryable: true } : {}),
          ...(s.failedIn ? { sdk_failed_in: s.failedIn } : {}),
          ...(s.folderUnknown ? { sdk_folder_unknown: true } : {}),
          ...(s.turn ? { sdk_turn: s.turn } : {}),
          ...(s.movedFrom ? { sdk_moved_from: s.movedFrom } : {}),
          ...(s.start && s.entry.pane_pid > 0 ? { pane_start: s.start } : {}),
          ...(s.warm ? { sdk_warm: true } : {}),
          ...(s.mcpSkip ? { sdk_mcp_skip: s.mcpSkip } : {}),
          runtime: 'sdk',
        }
        writeFileAtomic(sdkWorkersPath(home), `${JSON.stringify({ v: 1, threads }, null, 2)}\n`, 0o600)
        return true
      } catch {
        return false
      }
    },
    delete(id) {
      try {
        const state = readState(home)
        if (state.kind === 'torn') return false
        if (state.kind === 'absent') return true
        const threads = { ...(state.raw.threads ?? {}) }
        if (!(id in threads)) return true
        delete threads[id]
        writeFileAtomic(sdkWorkersPath(home), `${JSON.stringify({ v: 1, threads }, null, 2)}\n`, 0o600)
        return true
      } catch {
        return false
      }
    },
  }
}
