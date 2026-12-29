// "Behind the curtain": the raw stream of an SDK thread, kept as `<home>/threads/<id>.trace.jsonl` (0600, in a 0700 folder), one JSON
// line per item (an `SdkTraceItem` of packages/protocol/src/sdk-host.ts), oldest first, `seq` counting up for the life of the thread
// (a roll never restarts it, and `<id>.trace.seq` keeps the last one when retention drops lines). A line written before v2 (`kind` instead of `type`) is read as the item it maps to. Kept: assistant text,
// local command output, each tool call with its input and ask state, tool results cut at 4 KB, file edits as unified diffs, turn results
// with usage, and errors. Streamed text is folded through the coalescer (text-coalescer.ts): held in memory while it streams
// (`live`), kept once as the finished message, or as an interrupted one when the stream breaks.
// Also kept: each `api_retry` (attempt, limit, delay, HTTP status, the SDK's error word) and the session's `init` (permission mode, MCP server names and statuses, whether the two channel tools were offered) and, on a
// turn's end, the tool names it was refused. Left out: thinking blocks, and the pointer line the runner types. The file rolls at 5 MB (the one older file is kept beside it as
// `.1`) and lines older than 7 days are dropped (`prune`). Nothing here is sent to push or notifications: the view reads it on request.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  type SdkApprovalDecisionT,
  type SdkTraceItemT,
  ThreadId,
  TRACE_RESULT_MAX_BYTES,
  TRACE_RETENTION_DAYS,
  TRACE_ROLL_BYTES,
} from '@talos-app/protocol'
import { ensureDir, writeFileAtomic } from '../fsutil.ts'
import { CHANNEL_TOOLS } from '../supervisor/worker-allow.ts'
import type { Clock } from './port.ts'
import { terminalStatusFromResult } from './stop-reason.ts'
import { makeTextCoalescer, type TextUpdate } from './text-coalescer.ts'

export type TraceEvent = SdkTraceItemT
/** An item as a page returns it: the legacy `kind` (the item's `type`) rides along. It replaces an ask's own `kind` on this wire. */
export type PagedEvent = Omit<TraceEvent, 'kind'> & { kind: string }
/** An item before it has its seq and time. */
type Part = SdkTraceItemT extends infer T ? (T extends unknown ? Omit<T, 'seq' | 'at'> : never) : never
/** A tool item's ask: waiting, or the owner's answer. */
export type ApprovalState = 'pending' | SdkApprovalDecisionT

export const traceDir = (home: string) => join(home, 'threads')
export const tracePath = (home: string, thread: string) => join(traceDir(home), `${thread}.trace.jsonl`)
/** The last seq assigned before retention dropped lines, so an emptied trace goes on from it. Holds the number only. */
const seqPath = (home: string, thread: string) => join(traceDir(home), `${thread}.trace.seq`)
/** The text a runner is streaming now, kept for the bridge process to read (the two are separate processes). Not a trace file: `prune` never lists it. */
export const livePath = (home: string, thread: string) => join(traceDir(home), `${thread}.trace.live.json`)
/** A live file nobody has touched for this long is a runner that died mid-stream: it shows nothing. */
export const LIVE_STALE_MS = 60_000

/** The streaming texts the runner last wrote for a thread; none when there is no file, it is stale or it does not read. */
export function readLive(home: string, thread: string, nowMs: number): string[] {
  if (!ThreadId.safeParse(thread).success) return []
  try {
    const f = JSON.parse(readFileSync(livePath(home, thread), 'utf8')) as { at?: unknown; texts?: unknown }
    if (typeof f.at !== 'number' || !Array.isArray(f.texts)) return []
    if (nowMs - f.at > LIVE_STALE_MS || f.at - nowMs > LIVE_STALE_MS) return []
    return f.texts.filter((x): x is string => typeof x === 'string' && x !== '')
  } catch {
    return []
  }
}

/** The text cut to `max` UTF-8 bytes (never in the middle of a character), and whether it was cut. */
export function cutBytes(text: string, max: number): { text: string; truncated: boolean } {
  const b = Buffer.from(text, 'utf8')
  if (b.length <= max) return { text, truncated: false }
  let end = max
  while (end > 0 && ((b[end] as number) & 0xc0) === 0x80) end--
  return { text: b.subarray(0, end).toString('utf8'), truncated: true }
}

const DIFF_MAX = 16 * 1024
const lines = (s: string): string[] => (s === '' ? [] : s.replace(/\n$/, '').split('\n'))

/** A file edit's input as a unified-style diff (one hunk per edit; the line numbers are the edit's own, not the file's), or null. */
export function editDiff(name: string, input: unknown): string | null {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const path = typeof o.file_path === 'string' ? o.file_path : null
  if (!path) return null
  const hunk = (oldS: string, newS: string, label: string) =>
    [`@@ ${label} @@`, ...lines(oldS).map((l) => `-${l}`), ...lines(newS).map((l) => `+${l}`)].join('\n')
  let body: string | null = null
  if (name === 'Edit' && typeof o.old_string === 'string' && typeof o.new_string === 'string')
    body = [`--- a/${path}`, `+++ b/${path}`, hunk(o.old_string, o.new_string, 'edit 1')].join('\n')
  else if (name === 'MultiEdit' && Array.isArray(o.edits))
    body = [
      `--- a/${path}`,
      `+++ b/${path}`,
      ...o.edits.flatMap((e, i) => {
        const x = e as Record<string, unknown>
        return typeof x?.old_string === 'string' && typeof x?.new_string === 'string'
          ? [hunk(x.old_string, x.new_string, `edit ${i + 1}`)]
          : []
      }),
    ].join('\n')
  else if (name === 'Write' && typeof o.content === 'string')
    body = ['--- /dev/null', `+++ b/${path}`, hunk('', o.content, 'new file')].join('\n')
  if (body === null) return null
  const c = cutBytes(body, DIFF_MAX)
  return c.truncated ? `${c.text}\n… cut` : c.text
}

const textOfResult = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (Array.isArray(content))
    return content
      .map((b) =>
        b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string'
          ? (b as { text: string }).text
          : `[${String((b as { type?: unknown })?.type ?? 'part')}]`,
      )
      .join('\n')
  return ''
}

/** The tool names a `result` message says were refused (`permission_denials`); names only, never an input. */
export function deniedToolNames(m: Record<string, unknown>): string[] {
  const d = m.permission_denials
  if (!Array.isArray(d)) return []
  return d.flatMap((x) => {
    const n = (x as { tool_name?: unknown } | null)?.tool_name
    return typeof n === 'string' ? [n] : []
  })
}

/** One text or one input field is cut at this many bytes: an event stays well under the frame limit the trace view reads through. */
const EVENT_FIELD_MAX = 32 * 1024

/** A tool call's input with every string cut at EVENT_FIELD_MAX (short fields stay as they are); `truncated` says one was. */
function cutInput(v: unknown): { value: unknown; truncated: boolean } {
  let truncated = false
  const walk = (x: unknown, depth: number): unknown => {
    if (typeof x === 'string') {
      const c = cutBytes(x, EVENT_FIELD_MAX)
      if (c.truncated) truncated = true
      return c.text
    }
    if (depth > 8) {
      truncated = true
      return '[deep]'
    }
    if (Array.isArray(x)) {
      if (x.length > 200) truncated = true
      return x.slice(0, 200).map((e) => walk(e, depth + 1))
    }
    if (x && typeof x === 'object')
      return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, e]) => [k, walk(e, depth + 1)]))
    return x
  }
  const value = walk(v, 0)
  // many mid-sized fields can still add up: past the limit the whole input is a cut JSON text
  const json = JSON.stringify(value) ?? 'null'
  if (Buffer.byteLength(json) <= 4 * EVENT_FIELD_MAX) return { value, truncated }
  return { value: cutBytes(json, 4 * EVENT_FIELD_MAX).text, truncated: true }
}

/** The SDK's own list of error words an `api_retry` can carry (`SDKAssistantMessageError`); any other word is kept as `unknown`. */
const RETRY_ERRORS: ReadonlySet<string> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'rate_limit',
  'overloaded',
  'invalid_request',
  'model_not_found',
  'server_error',
  'unknown',
  'max_output_tokens',
  'cloud_credential_error',
])
/** A count the frame gave: a whole number from 0, else 0 (one bad number never drops the item). */
const countOf = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), Number.MAX_SAFE_INTEGER) : 0

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function assistantMessage(text: string, status: 'completed' | 'interrupted' = 'completed'): Part {
  const c = cutBytes(text, EVENT_FIELD_MAX)
  return {
    type: 'assistant_message',
    status,
    text: c.text,
    ...(c.truncated ? { truncated: true } : {}),
  }
}

/** One SDK message as the items the trace keeps (none for a message it leaves out). */
export function traceParts(msg: unknown): Part[] {
  const m = (msg && typeof msg === 'object' ? msg : {}) as Record<string, unknown>
  const out: Part[] = []
  if (m.type === 'assistant' || m.type === 'user') {
    const content = (m.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return out
    for (const raw of content) {
      const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
      if (m.type === 'assistant' && b.type === 'text' && typeof b.text === 'string') {
        out.push(assistantMessage(b.text))
      } else if (m.type === 'assistant' && b.type === 'tool_use') {
        const name = String(b.name ?? '')
        const diff = editDiff(name, b.input)
        const input = cutInput(b.input ?? null)
        out.push({
          type: 'tool',
          status: 'running',
          toolUseId: String(b.id ?? '') || 'unknown',
          toolName: name || 'unknown',
          input: input.value,
          ...(input.truncated ? { inputTruncated: true } : {}),
          ...(diff ? { diff } : {}),
        })
      } else if (m.type === 'user' && b.type === 'tool_result') {
        const c = cutBytes(textOfResult(b.content), TRACE_RESULT_MAX_BYTES)
        out.push({
          type: 'tool',
          status: b.is_error === true ? 'failed' : 'completed',
          toolUseId: String(b.tool_use_id ?? '') || 'unknown',
          toolName: null,
          input: null,
          output: c.text,
          isError: b.is_error === true,
          ...(c.truncated ? { outputTruncated: true } : {}),
        })
      }
      // thinking blocks, and the user's own text (the pointer line), are not kept
    }
  } else if (m.type === 'system' && m.subtype === 'local_command_output') {
    if (typeof m.content === 'string' && m.content !== '') out.push(assistantMessage(m.content))
  } else if (m.type === 'system' && m.subtype === 'init') {
    // what the child says it starts with: names and statuses only (no paths, no env), for finding out why a tool was never offered
    const tools = Array.isArray(m.tools) ? m.tools.filter((t): t is string => typeof t === 'string') : []
    const servers = (Array.isArray(m.mcp_servers) ? m.mcp_servers : []).flatMap((s) => {
      const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
      return typeof o.name === 'string' ? [{ name: o.name, status: String(o.status ?? '') }] : []
    })
    out.push({
      type: 'session_init',
      status: 'completed',
      permissionMode: String(m.permissionMode ?? ''),
      mcpServers: servers,
      hasReadInbound: tools.includes(CHANNEL_TOOLS[0] as string),
      hasReply: tools.includes(CHANNEL_TOOLS[1] as string),
    })
  } else if (m.type === 'system' && m.subtype === 'compact_boundary') {
    // where the conversation was cut: the trigger and the sizes only (a number is kept, nothing else of the metadata)
    const meta = (m.compact_metadata && typeof m.compact_metadata === 'object' ? m.compact_metadata : {}) as Record<
      string,
      unknown
    >
    out.push({
      type: 'compact_boundary',
      status: 'completed',
      trigger: meta.trigger === 'auto' ? 'auto' : 'manual',
      ...(num(meta.pre_tokens) !== undefined ? { preTokens: num(meta.pre_tokens) } : {}),
      ...(num(meta.post_tokens) !== undefined ? { postTokens: num(meta.post_tokens) } : {}),
    })
  } else if (
    m.type === 'system' &&
    m.subtype === 'status' &&
    (m.status === 'compacting' || m.compact_result === 'failed')
  ) {
    // the cut is under way (running) or did not work (failed); the finished cut is the compact_boundary above. The trigger is not told here.
    out.push({ type: 'compact_boundary', status: m.status === 'compacting' ? 'running' : 'failed', trigger: 'auto' })
  } else if (m.type === 'system' && m.subtype === 'api_retry') {
    // a request that failed and will be tried again: the numbers, the HTTP status and the error word from the SDK's list, nothing else
    const status = m.error_status
    out.push({
      type: 'api_retry',
      status: 'running',
      attempt: countOf(m.attempt),
      maxRetries: countOf(m.max_retries),
      delayMs: countOf(m.retry_delay_ms),
      errorStatus:
        typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      error: typeof m.error === 'string' && RETRY_ERRORS.has(m.error) ? m.error : 'unknown',
      ...(m.no_response != null && m.no_response !== false ? { noResponse: true } : {}),
    })
  } else if (m.type === 'result') {
    const u = (m.usage && typeof m.usage === 'object' ? m.usage : {}) as Record<string, unknown>
    // the same reading as the stop line: a success envelope with HTTP 429, an overload or a failing terminal reason is a failed turn
    const failed = m.is_error === true || terminalStatusFromResult(m as unknown as SDKResultMessage) === 'failed'
    out.push({
      type: 'turn_result',
      status: failed ? 'failed' : 'completed',
      subtype: String(m.subtype ?? ''),
      isError: m.is_error === true,
      permissionDenials: deniedToolNames(m),
      ...(num(m.duration_ms) !== undefined ? { durationMs: num(m.duration_ms) } : {}),
      ...(num(m.num_turns) !== undefined ? { numTurns: num(m.num_turns) } : {}),
      ...(num(m.total_cost_usd) !== undefined ? { costUsd: num(m.total_cost_usd) } : {}),
      usage: {
        input: num(u.input_tokens) ?? 0,
        output: num(u.output_tokens) ?? 0,
        cacheRead: num(u.cache_read_input_tokens) ?? 0,
        cacheNew: num(u.cache_creation_input_tokens) ?? 0,
      },
    })
  }
  return out
}

/** A line written before v2 (`kind`, the trace's own field names) as the item it maps to; null for a kind with no item. */
export function legacyToItem(e: Record<string, unknown>): SdkTraceItemT | null {
  const base = { seq: e.seq as number, at: e.at as string }
  const u = (e.usage && typeof e.usage === 'object' ? e.usage : {}) as Record<string, unknown>
  switch (e.kind) {
    case 'text':
      return {
        ...base,
        status: 'completed',
        type: 'assistant_message',
        text: String(e.text ?? ''),
        ...(e.truncated ? { truncated: true } : {}),
      }
    case 'tool_use':
      return {
        ...base,
        status: 'running',
        type: 'tool',
        toolUseId: String(e.id ?? '') || 'unknown',
        toolName: String(e.name ?? '') || 'unknown',
        input: e.input,
        ...(e.truncated ? { inputTruncated: true } : {}),
        ...(typeof e.diff === 'string' ? { diff: e.diff } : {}),
      }
    case 'tool_result':
      return {
        ...base,
        status: e.is_error ? 'failed' : 'completed',
        type: 'tool',
        toolUseId: String(e.tool_use_id ?? '') || 'unknown',
        toolName: null,
        input: null,
        output: String(e.content ?? ''),
        isError: e.is_error === true,
        ...(e.truncated ? { outputTruncated: true } : {}),
      }
    case 'init':
      return {
        ...base,
        status: 'completed',
        type: 'session_init',
        permissionMode: String(e.permission_mode ?? ''),
        mcpServers: Array.isArray(e.mcp_servers) ? (e.mcp_servers as { name: string; status: string }[]) : [],
        hasReadInbound: e.has_read_inbound === true,
        hasReply: e.has_reply === true,
      }
    case 'result':
      return {
        ...base,
        status: e.is_error ? 'failed' : 'completed',
        type: 'turn_result',
        subtype: String(e.subtype ?? ''),
        isError: e.is_error === true,
        permissionDenials: Array.isArray(e.permission_denials) ? (e.permission_denials as string[]) : [],
        ...(num(e.duration_ms) !== undefined ? { durationMs: num(e.duration_ms) } : {}),
        ...(num(e.num_turns) !== undefined ? { numTurns: num(e.num_turns) } : {}),
        ...(num(e.total_cost_usd) !== undefined ? { costUsd: num(e.total_cost_usd) } : {}),
        usage: {
          input: num(u.input_tokens) ?? 0,
          output: num(u.output_tokens) ?? 0,
          cacheRead: num(u.cache_read_input_tokens) ?? 0,
          cacheNew: num(u.cache_creation_input_tokens) ?? 0,
        },
      }
    case 'error':
      return { ...base, status: 'failed', type: 'error', text: String(e.text ?? '') }
    default:
      return null
  }
}

/** Adds the items of a trace file's text to `bySeq`. */
function addItems(text: string, bySeq: Map<number, TraceEvent>): void {
  for (const l of text.split('\n')) {
    if (!l) continue
    try {
      const e = JSON.parse(l) as Record<string, unknown>
      if (!Number.isInteger(e.seq) || typeof e.at !== 'string') continue
      if (typeof e.type === 'string') bySeq.set(e.seq as number, e as unknown as TraceEvent)
      else if (typeof e.kind === 'string') {
        const item = legacyToItem(e)
        if (item) bySeq.set(item.seq, item)
      }
    } catch {
      // a torn last line
    }
  }
}

const oldestFirst = (bySeq: Map<number, TraceEvent>) => [...bySeq.values()].sort((a, b) => a.seq - b.seq)

/** How much of the end of a trace file `readFrom` reads at first. */
const TAIL_BYTES = 64 * 1024

export type TraceOptions = {
  home: string
  now: () => number
  audit?: (event: string, fields?: Record<string, string>) => void
  /** The timer the text coalescer uses (default: the real one). */
  clock?: Pick<Clock, 'setTimeout' | 'clearTimeout'>
  /** The coalescer's window in ms (default 100). */
  flushMs?: number
  /** How a trace file is read (default: the real one); a test rolls the file in the middle of a read through it. */
  readText?: (path: string) => string
}

/** More than this many bytes of one streaming text are dropped (the finished message is what is kept; this only bounds memory). */
const STREAM_MAX = 4 * EVENT_FIELD_MAX

const realClock: Pick<Clock, 'setTimeout' | 'clearTimeout'> = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms)
    h.unref?.()
    return h
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
}

type StreamState = { msgId: string; open: Map<string, Map<number, number>> }
const turnKey = (thread: string, msgId: string) => JSON.stringify([thread, msgId])

export class TraceStore {
  private readonly seqs = new Map<string, number>()
  /** The ask state of each tool call by thread, until its result is kept. */
  private readonly asks = new Map<string, Map<string, ApprovalState>>()
  private readonly streams = new Map<string, StreamState>()
  /** The text each streaming item had at the coalescer's last update, by turn then item. */
  private readonly liveText = new Map<string, Map<string, string>>()
  private interrupting = false
  private readonly coalescer
  constructor(private readonly o: TraceOptions) {
    this.coalescer = makeTextCoalescer({
      flushMs: o.flushMs ?? 100,
      clock: o.clock ?? realClock,
      onUpdate: (u) => this.onText(u),
    })
  }

  /** Keeps what one SDK message shows. Never throws: a failed write is audited and dropped (the session goes on). */
  append(thread: string, msg: unknown): void {
    const m = (msg && typeof msg === 'object' ? msg : {}) as Record<string, unknown>
    if (m.type === 'stream_event') {
      this.stream(thread, m)
      return
    }
    if (m.type === 'result') this.interrupt(thread)
    if (m.type === 'assistant') this.settle(thread, m)
    for (const p of traceParts(msg)) {
      if (p.type === 'tool') {
        const ask = this.asks.get(thread)?.get(p.toolUseId)
        if (ask) {
          p.approval = ask
          if (p.status !== 'running') this.asks.get(thread)?.delete(p.toolUseId)
        }
      }
      this.write(thread, p)
    }
  }

  /** An error line: a child that died, a stream that broke. Text still streaming is kept first, as interrupted. No text (a stream that ended cleanly): that is all, no line is added. */
  error(thread: string, text: string): void {
    this.interrupt(thread)
    if (text === '') return
    this.write(thread, { type: 'error', status: 'failed', text: cutBytes(text, 1024).text })
  }

  /**
   * The state of an ask: waiting, or the owner's answer. Kept as an `approval_request` item keyed by the ask's `requestId`
   * (`toolUseId` only when the ask has one); a tool call's items carry the state while the ask has a `toolUseId`.
   */
  approval(
    thread: string,
    a: {
      requestId: string
      toolUseId?: string
      tool?: string
      state: ApprovalState
      prompt?: string
      reason?: string
      /** Nobody was asked: Talos let the call through, and `reason` says why (no-card.ts). */
      by?: 'talos'
    },
  ): void {
    if (!ThreadId.safeParse(thread).success) return
    if (a.toolUseId && !a.by && !a.toolUseId.startsWith('dialog:') && !a.toolUseId.startsWith('elicitation:')) {
      const m = this.asks.get(thread) ?? new Map<string, ApprovalState>()
      this.asks.set(thread, m)
      m.set(a.toolUseId, a.state)
    }
    this.write(thread, {
      type: 'approval_request',
      status: a.state === 'pending' ? 'waiting' : 'completed',
      requestId: a.requestId,
      ...(a.toolUseId ? { toolUseId: a.toolUseId } : {}),
      ...(a.tool ? { tool: a.tool } : {}),
      ...(a.prompt ? { prompt: cutBytes(a.prompt, 8000).text } : {}),
      ...(a.reason ? { reason: cutBytes(a.reason, 8000).text } : {}),
      ...(a.state !== 'pending' ? { decision: a.state } : {}),
      ...(a.by ? { by: a.by } : {}),
    })
  }

  private liveTexts(thread: string): string[] {
    const out: string[] = []
    for (const [turn, items] of this.liveText) {
      if ((JSON.parse(turn) as [string, string])[0] !== thread) continue
      out.push(...items.values())
    }
    return out
  }

  /** The text still streaming (as of the coalescer's last update), as items that are not kept yet. */
  live(thread: string): SdkTraceItemT[] {
    const seq = this.nextSeq(thread)
    const at = new Date(this.o.now()).toISOString()
    return this.liveTexts(thread).map((text) => ({
      seq,
      at,
      type: 'assistant_message' as const,
      status: 'running' as const,
      streaming: true,
      text,
    }))
  }

  /** Mirrors the streaming text into the thread's live file, so the bridge process (which has no coalescer) can show it. */
  private syncLive(thread: string): void {
    if (!ThreadId.safeParse(thread).success) return
    const texts = this.liveTexts(thread)
    try {
      if (texts.length === 0) rmSync(livePath(this.o.home, thread), { force: true })
      else {
        ensureDir(traceDir(this.o.home))
        writeFileAtomic(livePath(this.o.home, thread), JSON.stringify({ at: this.o.now(), texts }), 0o600)
      }
    } catch (e) {
      this.o.audit?.('sdk_trace_write_failed', { thread, runtime: 'sdk', error: (e as Error).message })
    }
  }

  /** A session starts: a live file left by one that died mid-stream is gone, and so is any text this store still held for the thread. */
  clearLive(thread: string): void {
    const st = this.streams.get(thread)
    if (st) for (const turn of st.open.keys()) this.coalescer.discardTurn(turn)
    this.streams.delete(thread)
    this.asks.delete(thread)
    for (const k of [...this.liveText.keys()])
      if ((JSON.parse(k) as [string, string])[0] === thread) this.liveText.delete(k)
    this.syncLive(thread)
  }

  /** Stops the coalescer's timer and drops what is streaming. */
  close(): void {
    this.coalescer.close()
    const threads = new Set([...this.liveText.keys()].map((k) => (JSON.parse(k) as [string, string])[0]))
    this.asks.clear()
    this.streams.clear()
    this.liveText.clear()
    for (const t of threads) this.syncLive(t)
  }

  private stream(thread: string, m: Record<string, unknown>): void {
    if (m.parent_tool_use_id) return // a sub-agent's stream is not this thread's reply
    const ev = (m.event && typeof m.event === 'object' ? m.event : {}) as Record<string, unknown>
    if (ev.type === 'message_start') {
      const id = (ev.message as { id?: unknown } | undefined)?.id
      const msgId = typeof id === 'string' ? id : ''
      const st = this.streams.get(thread)
      if (st) st.msgId = msgId
      else this.streams.set(thread, { msgId, open: new Map() })
      return
    }
    const d = ev.delta as { type?: unknown; text?: unknown } | undefined
    if (ev.type !== 'content_block_delta' || d?.type !== 'text_delta' || typeof d.text !== 'string' || d.text === '')
      return
    const st = this.streams.get(thread) ?? { msgId: '', open: new Map<string, Map<number, number>>() }
    this.streams.set(thread, st)
    const turn = turnKey(thread, st.msgId)
    const index = typeof ev.index === 'number' ? ev.index : 0
    const items = st.open.get(turn) ?? new Map<number, number>()
    st.open.set(turn, items)
    const have = items.get(index) ?? 0
    if (have > STREAM_MAX) return
    items.set(index, have + Buffer.byteLength(d.text))
    this.coalescer.append({ turnId: turn, itemId: String(index), delta: d.text })
  }

  /** A finished assistant message ends the streams of its text blocks (the message has the whole text). */
  private settle(thread: string, m: Record<string, unknown>): void {
    const st = this.streams.get(thread)
    const id = (m.message as { id?: unknown } | undefined)?.id
    const content = (m.message as { content?: unknown } | undefined)?.content
    if (!st || typeof id !== 'string' || !Array.isArray(content)) return
    const turn = turnKey(thread, id)
    const items = st.open.get(turn)
    if (!items) return
    const open = [...items.keys()].sort((a, b) => a - b)
    for (const b of content) {
      const x = (b && typeof b === 'object' ? b : {}) as { type?: unknown; text?: unknown }
      if (x.type !== 'text') continue
      const index = open.shift()
      if (index === undefined) break
      items.delete(index)
      this.coalescer.complete({
        turnId: turn,
        itemId: String(index),
        finalText: String(x.text ?? ''),
        emitEmpty: false,
      })
    }
    if (items.size === 0) st.open.delete(turn)
  }

  /** Keeps every text still streaming on a thread as an interrupted message (a turn ended or a stream broke before its message came). */
  private interrupt(thread: string): void {
    this.asks.delete(thread)
    const st = this.streams.get(thread)
    if (!st) return
    this.interrupting = true
    try {
      for (const turn of st.open.keys()) this.coalescer.flushTurn(turn)
    } finally {
      this.interrupting = false
    }
    st.open.clear()
  }

  private onText(u: TextUpdate): void {
    if (!u.completed) {
      const items = this.liveText.get(u.turnId) ?? new Map<string, string>()
      this.liveText.set(u.turnId, items)
      items.set(u.itemId, cutBytes(u.text, EVENT_FIELD_MAX).text)
      this.syncLive((JSON.parse(u.turnId) as [string, string])[0])
      return
    }
    const items = this.liveText.get(u.turnId)
    items?.delete(u.itemId)
    if (items?.size === 0) this.liveText.delete(u.turnId)
    this.syncLive((JSON.parse(u.turnId) as [string, string])[0])
    if (!this.interrupting || u.text === '') return
    const thread = (JSON.parse(u.turnId) as [string, string])[0]
    this.write(thread, assistantMessage(u.text, 'interrupted'))
  }

  private write(thread: string, part: Part): void {
    if (!ThreadId.safeParse(thread).success) return
    try {
      ensureDir(traceDir(this.o.home))
      const seq = this.nextSeq(thread)
      const line = `${JSON.stringify({ seq, at: new Date(this.o.now()).toISOString(), ...part })}\n`
      const path = tracePath(this.o.home, thread)
      let size = 0
      try {
        size = statSync(path).size
      } catch {
        size = 0
      }
      if (size + Buffer.byteLength(line) > TRACE_ROLL_BYTES && size > 0) renameSync(path, `${path}.1`)
      const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
      try {
        // a crash or a short write can leave a torn last line: this item still starts on its own line
        const end = fstatSync(fd).size
        const last = Buffer.alloc(1)
        const torn = end > 0 && readSync(fd, last, 0, 1, end - 1) === 1 && last[0] !== 0x0a
        writeSync(fd, torn ? `\n${line}` : line)
      } finally {
        closeSync(fd)
      }
      this.seqs.set(thread, seq)
    } catch (e) {
      this.o.audit?.('sdk_trace_write_failed', { thread, runtime: 'sdk', error: (e as Error).message })
    }
  }

  /** The seq the thread's next item gets. */
  nextSeq(thread: string): number {
    return (this.seqs.get(thread) ?? this.lastSeq(thread)) + 1
  }

  /** The newest seq on disk: of the kept items, or the mark retention left when it dropped newer ones. 0 for none. */
  private lastSeq(thread: string): number {
    let mark = 0
    try {
      mark = Number(readFileSync(seqPath(this.o.home, thread), 'utf8'))
    } catch {
      // nothing was ever dropped
    }
    const evs = this.readFrom(thread, Number.POSITIVE_INFINITY)
    return Math.max(Number.isSafeInteger(mark) ? mark : 0, evs[evs.length - 1]?.seq ?? 0)
  }

  /**
   * Every kept item of a thread, oldest first. The current file is read first and the rolled one (`.1`) second: a roll between the two
   * reads then shows the same lines twice (merged by seq), never loses the lines that were just rolled.
   */
  read(thread: string): TraceEvent[] {
    if (!ThreadId.safeParse(thread).success) return []
    const path = tracePath(this.o.home, thread)
    const bySeq = new Map<number, TraceEvent>()
    for (const p of [path, `${path}.1`]) {
      let text = ''
      try {
        text = (this.o.readText ?? ((x) => readFileSync(x, 'utf8')))(p)
      } catch {
        continue
      }
      addItems(text, bySeq)
    }
    return oldestFirst(bySeq)
  }

  /**
   * At least every kept item after `afterSeq`, oldest first, from the end of the current file. An item at or below `afterSeq` found
   * there proves that none is missing; when the file does not reach back that far (it was just rolled), every kept item is read.
   */
  private readFrom(thread: string, afterSeq: number): TraceEvent[] {
    if (!ThreadId.safeParse(thread).success) return []
    let fd: number | undefined
    try {
      fd = openSync(tracePath(this.o.home, thread), constants.O_RDONLY | constants.O_NOFOLLOW)
      const size = fstatSync(fd).size
      for (let want = TAIL_BYTES; ; want *= 4) {
        const n = Math.min(want, size)
        const buf = Buffer.alloc(n)
        const text = buf.toString('utf8', 0, readSync(fd, buf, 0, n, size - n))
        const bySeq = new Map<number, TraceEvent>()
        addItems(n < size ? text.slice(text.indexOf('\n') + 1) : text, bySeq)
        const items = oldestFirst(bySeq)
        if (items[0] && items[0].seq <= afterSeq) return items
        if (n === size) break
      }
    } catch {
      // not there or not readable: the full read decides
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
    return this.read(thread)
  }

  /**
   * A page: the items after `afterSeq`, at most `limit` and `maxBytes` of JSON (at least one when there is one). Each carries `kind`
   * (its `type`) too, which the answer frame (`thread.trace.response`) still requires. With `beforeSeq` it is the newest such page
   * below it (0: below nothing, from the newest): the items stay oldest first, and `has_older` says whether more are kept before them.
   */
  page(
    thread: string,
    afterSeq: number,
    limit: number,
    maxBytes = 200_000,
    beforeSeq?: number,
  ): {
    events: Array<PagedEvent>
    next_seq: number
    has_more: boolean
    /** Only for a page asked with `beforeSeq`. */
    prev_seq?: number
    has_older?: boolean
  } {
    const kept = beforeSeq === undefined && afterSeq > 0 ? this.readFrom(thread, afterSeq) : this.read(thread)
    const all = kept.filter(
      (e) => e.seq > afterSeq && (beforeSeq === undefined || beforeSeq === 0 || e.seq < beforeSeq),
    )
    const withKind = (e: TraceEvent) => ({ ...e, kind: e.type })
    const events: Array<PagedEvent> = []
    let bytes = 0
    const take = (e: TraceEvent): boolean => {
      const item = withKind(e)
      const n = Buffer.byteLength(JSON.stringify(item))
      if (events.length >= limit || (events.length > 0 && bytes + n > maxBytes)) return false
      events.push(item)
      bytes += n
      return true
    }
    if (beforeSeq === undefined) {
      for (const e of all) if (!take(e)) break
    } else {
      for (let i = all.length - 1; i >= 0; i--) if (!take(all[i] as TraceEvent)) break
      events.reverse()
    }
    const first = events[0]?.seq
    const last = events[events.length - 1]?.seq
    const out = { events, next_seq: last ?? afterSeq, has_more: events.length < all.length }
    if (beforeSeq === undefined) return out
    return {
      ...out,
      // backwards: more is kept past the page when a newer item exists (the caller may not have it yet)
      has_more: kept.some((e) => e.seq > (last ?? afterSeq)),
      prev_seq: first ?? beforeSeq,
      has_older: first === undefined ? false : kept.some((e) => e.seq > afterSeq && e.seq < first),
    }
  }

  /** `prune` for every thread that has a trace file here, whether it is an sdk thread now or not (a thread flipped to cli or removed keeps no tool output for ever). */
  pruneAll(): void {
    let names: string[] = []
    try {
      names = readdirSync(traceDir(this.o.home))
    } catch {
      return
    }
    // a runner that died mid-stream leaves its live file (and maybe a half-written temp file) behind: swept once stale
    for (const n of names) {
      if (!/\.trace\.live\.json$/.test(n) && !/^\.[a-z0-9]+\.tmp$/.test(n)) continue
      const f = join(traceDir(this.o.home), n)
      try {
        if (this.o.now() - statSync(f).mtimeMs > LIVE_STALE_MS) rmSync(f, { force: true })
      } catch {
        // gone already
      }
    }
    const ids = new Set(names.map((n) => /^(.+)\.trace\.jsonl(?:\.1)?$/.exec(n)?.[1]).filter((x): x is string => !!x))
    this.prune([...ids].filter((id) => ThreadId.safeParse(id).success))
  }

  /** Drops what is older than the retention: lines by their time, a file with nothing left is removed. */
  prune(threads: readonly string[]): void {
    const cutoff = new Date(this.o.now() - TRACE_RETENTION_DAYS * 86_400_000).toISOString()
    for (const t of threads) {
      const path = tracePath(this.o.home, t)
      let marked = false
      for (const p of [`${path}.1`, path]) {
        let text: string
        try {
          text = readFileSync(p, 'utf8')
        } catch {
          continue
        }
        const all = text.split('\n').filter(Boolean)
        const keep = all.filter((l) => {
          try {
            return ((JSON.parse(l) as { at?: string }).at ?? '') >= cutoff
          } catch {
            return false
          }
        })
        if (keep.length === all.length) continue
        // before the first line goes: keep the last seq, or a saved cursor would be ahead of everything written after a restart.
        // A failed write never holds the retention back.
        if (!marked && ThreadId.safeParse(t).success) {
          try {
            writeFileAtomic(seqPath(this.o.home, t), String(this.lastSeq(t)), 0o600)
            marked = true
          } catch (e) {
            this.o.audit?.('sdk_trace_prune_failed', { thread: t, runtime: 'sdk', error: (e as Error).message })
          }
        }
        try {
          if (keep.length === 0) rmSync(p, { force: true })
          else writeFileAtomic(p, `${keep.join('\n')}\n`, 0o600)
        } catch (e) {
          this.o.audit?.('sdk_trace_prune_failed', { thread: t, runtime: 'sdk', error: (e as Error).message })
        }
      }
    }
  }
}
