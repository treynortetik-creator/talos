// The SDK runner's context meter feed (#1465). A pane thread's context reaches the app by way of Claude Code's transcript file, read on the
// hub's poll (router/worker-context.ts). An SDK thread has the same numbers in the messages of its own query, so they are taken from there
// and do not wait on a file Claude Code may flush late or keep elsewhere: the last main-chain reply's `usage` is what that call put in the
// window (input + cache creation + cache read, the sum the transcript reader uses), and a result's `modelUsage[...].contextWindow` is the
// window's true size. Both are written to `workers/<thread>/sdk-context.json` (tmp + rename, 0600), which the context feed reads for an SDK
// entry and sends as the same scoped `session.state` a pane thread gets. Never throws: a failed write only leaves the meter on the transcript.
import { CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN, ThreadId } from '@talos-app/protocol'
import { readJsonFile, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { workerDir } from '../worker/files.ts'
import type { SdkContextUsage, SdkMessage } from './port.ts'

/** How long the session is given to say its context figures before `/context` is typed in and the meter keeps the result's window. */
export const CONTEXT_ASK_MS = 5000

export const SDK_CONTEXT_FILE = 'sdk-context.json'
export const sdkContextPath = (home: string, thread: string) => `${workerDir(home, thread)}/${SDK_CONTEXT_FILE}`

/** What the file holds: the session it is for, the last reply's tokens, the window when a result has named it, and when it was taken (ms). */
export type SdkContextFile = { v: 1; session_id: string; tokens: number; window?: number; at: number }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)

/** The tokens one reply put in the window, or undefined when the message is not a main-chain reply with a usage. */
export function replyTokens(m: SdkMessage): number | undefined {
  if (m.type !== 'assistant' || m.parent_tool_use_id != null || !isObj(m.message) || !isObj(m.message.usage))
    return undefined
  // A local slash command (/cost, /model ...) makes Claude Code emit a synthetic reply: model "<synthetic>", usage all zero. It is no call.
  if (m.message.model === '<synthetic>') return undefined
  const u = m.message.usage
  if (typeof u.input_tokens !== 'number' || !Number.isFinite(u.input_tokens) || u.input_tokens < 0) return undefined
  const total = Math.round(u.input_tokens + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens))
  return total > 0 ? total : undefined // a real call always has a prompt; zero is a stand-in, never a reading
}

/** True when a `modelUsage` entry states its token counts and all are zero: the result of a turn that made no model call. */
const idleUsage = (v: Record<string, unknown>): boolean => {
  const keys = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens']
  return keys.some((k) => typeof v[k] === 'number') && keys.every((k) => count(v[k]) === 0)
}

/** A figure the SDK or the file can give that is a sane window size. */
const isWindow = (w: unknown): w is number =>
  typeof w === 'number' && Number.isInteger(w) && w >= CONTEXT_WINDOW_MIN && w <= CONTEXT_WINDOW_MAX

/** The largest sane `contextWindow` in a result's `modelUsage`, or undefined. */
export function resultWindow(m: SdkMessage): number | undefined {
  const mu = (m as { modelUsage?: unknown }).modelUsage
  if (m.type !== 'result' || !isObj(mu)) return undefined
  let best: number | undefined
  for (const v of Object.values(mu)) {
    if (isObj(v) && idleUsage(v)) continue // a slash command's result names a default window, not the model's
    const w = isObj(v) ? v.contextWindow : undefined
    if (isWindow(w)) best = Math.max(best ?? 0, w)
  }
  return best
}

/** Files whose session has named its window through `getContextUsage` since this start (a fresh session's own answer is the model's 1M). */
const named = new Set<string>()

/**
 * `/context` of a session that has not named its window yet: the window the file still holds (Claude compacts there) when it is smaller than the
 * one given and holds the tokens. "Free" is then the window less what is taken (used rows and the kept-for-compacting row), never below 0.
 */
export function fitContext(file: string, u: SdkContextUsage): SdkContextUsage {
  const w = named.has(file) ? undefined : readJsonFile<Partial<SdkContextFile> | null>(file)?.window
  if (!isWindow(w) || w >= u.maxTokens || u.totalTokens > w) return u
  const rows = u.categories ?? []
  const taken = rows.reduce(
    (n, c) => (c.kind === 'free' || c.kind === 'deferred' || c.isDeferred ? n : n + c.tokens),
    0,
  )
  const categories = rows.map((c) => (c.kind === 'free' ? { ...c, tokens: Math.max(0, w - taken) } : c))
  return { ...u, maxTokens: w, ...(u.categories ? { categories } : {}) }
}

export class SdkContextRecorder {
  private readonly last = new Map<string, SdkContextFile>()
  /** The last window a result named, kept across a compaction (the window does not change with the history). */
  private readonly windows = new Map<string, number>()
  /** The window the session itself reports (`getContextUsage`, the figure `/context` shows): it wins over a result's model window (#1533). */
  private readonly reported = new Map<string, number>()

  private pathOf(thread: string): string {
    return this.d.file?.(thread) ?? sdkContextPath(this.d.home, thread)
  }

  private windowOf(thread: string): number | undefined {
    return this.reported.get(thread) ?? this.windows.get(thread)
  }

  /**
   * The window the session says it has. A result's `modelUsage[...].contextWindow` is the model's own (1M), while `/context` and the
   * compaction go by the session's (400k): the header must divide by the same number `/context` shows. Kept across later results (the
   * caller asks again after each one). A figure that is not a sane window is ignored.
   */
  setWindow(thread: string, sessionId: string, window: unknown): void {
    try {
      if (!ThreadId.safeParse(thread).success) return
      if (!isWindow(window)) return
      this.reported.set(thread, window)
      named.add(this.pathOf(thread))
      const prev = this.last.get(thread)
      if (!prev || prev.session_id !== sessionId || prev.window === window) return
      const next: SdkContextFile = { ...prev, window }
      this.last.set(thread, next)
      writeJsonAtomic(this.pathOf(thread), next)
    } catch {
      // the meter keeps what it has
    }
  }

  /** After a result: asks the session its window (when the query can say) and records it. Never throws, never waits for the caller. */
  syncWindow(
    thread: string,
    sessionId: string,
    m: SdkMessage,
    q: { getContextUsage?(o?: { detail?: 'summary' | 'full' }): Promise<SdkContextUsage> } | null | undefined,
  ): void {
    if (m.type !== 'result' || typeof q?.getContextUsage !== 'function') return
    const sid = typeof m.session_id === 'string' && m.session_id ? m.session_id : sessionId
    try {
      let late = false
      const timer = setTimeout(() => {
        late = true // a call that hangs is given up on: its answer, if it ever comes, is not used
      }, this.d.askMs ?? CONTEXT_ASK_MS)
      timer.unref?.()
      Promise.resolve()
        .then(() => q.getContextUsage?.({ detail: 'summary' }))
        .then((u) => {
          clearTimeout(timer)
          if (!late) this.setWindow(thread, sid, u?.maxTokens)
        })
        .catch(() => clearTimeout(timer))
    } catch {
      // a query that throws at once leaves the result's window
    }
  }

  constructor(
    private readonly d: { home: string; now: () => number; file?: (thread: string) => string; askMs?: number },
  ) {}

  /**
   * After a restart or a rewind no result has named the window yet. The one this thread last had is in the file: the best figure
   * until the first result, also when the conversation got a new id.
   */
  private recall(thread: string): void {
    const kept = readJsonFile<Partial<SdkContextFile> | null>(this.pathOf(thread))
    const w = kept?.window
    if (isWindow(w)) this.windows.set(thread, w)
  }

  /** One message of `thread`'s query. `sessionId` is the one the entry holds (a message's own id wins). */
  onMessage(thread: string, sessionId: string, m: SdkMessage): void {
    try {
      if (!ThreadId.safeParse(thread).success) return
      const sid = typeof m.session_id === 'string' && m.session_id ? m.session_id : sessionId
      if (!sid) return
      if (m.type === 'system' && m.subtype === 'init') named.delete(this.pathOf(thread)) // a new start has named nothing yet
      if (m.type === 'system' && m.subtype === 'compact_boundary') {
        // The history was replaced: the old figure is wrong and the summarising call's own reply is not the new size. Nothing stands until the
        // next reply, whose usage is the post-compact figure.
        this.last.delete(thread)
        removeFile(this.pathOf(thread))
        return
      }
      const tokens = replyTokens(m)
      const window = resultWindow(m)
      if (tokens === undefined && window === undefined) return
      if (this.windowOf(thread) === undefined && !this.last.has(thread)) this.recall(thread)
      // a result's model window is the larger one: it never lifts what the file or the session already says (no flicker before the session answers)
      if (window !== undefined) this.windows.set(thread, Math.min(window, this.windows.get(thread) ?? window))
      const prev = this.last.get(thread)
      const kept = prev && prev.session_id === sid ? prev : undefined
      if (!kept && tokens === undefined) return // a window with no reply to go with it says nothing yet
      const next: SdkContextFile = {
        v: 1,
        session_id: sid,
        tokens: tokens ?? (kept as SdkContextFile).tokens,
        ...(this.windowOf(thread) !== undefined ? { window: this.windowOf(thread) as number } : {}),
        at: tokens !== undefined || !kept ? this.d.now() : kept.at,
      }
      if (kept && kept.tokens === next.tokens && kept.window === next.window) return
      this.last.set(thread, next)
      writeJsonAtomic(this.pathOf(thread), next)
    } catch {
      // the meter falls back to the transcript; the session is never stopped by it
    }
  }
}
