// The bridge's side of "Behind the curtain": answers the signed `thread.trace.request` from the runner's trace files. The runner may
// live in another process (the supervise command); the files are the only thing they share. Only a thread the SDK runner hosts has a
// trace to read: any other thread id gets an empty page, never a file read.
import { existsSync } from 'node:fs'
import { THREAD_TRACE_LIVE_MAX } from '@talos-app/protocol'
import { mainSessionHome } from '../main-wake.ts'
import { redact } from '../redact.ts'
import type { ThreadTraceService } from '../v2-seams.ts'
import { sdkThreadIds } from './store.ts'
import { cutBytes, readLive, type TraceOptions, TraceStore, tracePath } from './trace.ts'
import { ackBatchOf, cleanOutput } from './trace-ids.ts'

/** What one answer's items and live text may add up to (the frame limit is 256 KB; the rest is the envelope and headroom). */
export const PAGE_BUDGET_BYTES = 200_000
/** The streaming text's share of it. */
export const LIVE_BUDGET_BYTES = 64 * 1024

// A worker can also have the id "main". Keep the supervisor's stream in its own directory.
export const mainTraceStore = (o: TraceOptions) => new TraceStore({ ...o, home: mainSessionHome(o.home) })
/** Fields that name an item and tie it to its neighbours (the app pairs a tool call with its result by `toolUseId`). They are ids, not text: kept as they are when they look like one (see `plainId`); anything else is replaced. */
const ID_FIELDS = [
  'id',
  'seq',
  'at',
  'kind',
  'type',
  'toolUseId',
  'requestId',
  'sessionId',
  'session_id',
  'turnId',
] as const

/** A key name that holds a secret, so a number or a flag under it is one too (a PIN, a numeric password). `pin` only as a whole word. */
const SECRET_KEY =
  /token|secret|passw|pwd|cookie|api[_-]?key|private[_-]?key|credential|authoriz|otp|(?:^|[_.-])pin(?:$|[_.-])/i
/** Names that count things (usage and limits): their numbers stay numbers even when the name says "tokens". */
const COUNT_KEY = /(?:^|_)(?:tokens|count|counts|total|max|min|limit|budget|used|remaining)(?:_|$)/
const snake = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
const secretScalarKey = (k: string) => SECRET_KEY.test(k) && !COUNT_KEY.test(snake(k))

/** What an identifier may look like, and the key shapes that must never pass as one. */
const ID_SHAPE = /^[A-Za-z0-9_:.-]{1,128}$/
const KEY_SHAPE = /^(?:sk-|ghp_|gho_|ghs_|ghu_|github_pat_|xox[abprs]-|Bearer|AKIA|ASIA|AIza|eyJ)/i
const plainId = (v: unknown): boolean =>
  typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string' && ID_SHAPE.test(v) && !KEY_SHAPE.test(v)

/**
 * A value cleaned with its name in front of it: the redactor's name=value rules (`password=...`, `DB_PASSWORD=...`, `api_key=...`) only
 * fire when it sees the name, so each value is read as `name=value`. Text that is not a secret comes back as it was.
 */
function cleanValue(key: string, v: unknown, depth: number): unknown {
  if (depth > 40) throw new Error('too deep')
  // a number or flag is cleaned only under a secret-looking name that is not a counter (usage sits under output_tokens and the like)
  if ((typeof v === 'number' || typeof v === 'boolean') && secretScalarKey(key)) return '[redacted]'
  if (typeof v === 'string') {
    const text = v
    const r = redact(`${key}=${text}`)
    if (r === `${key}=${text}`) return v
    return r.startsWith(`${key}=`) ? r.slice(key.length + 1) : '[redacted]'
  }
  if (Array.isArray(v)) return v.map((x) => cleanValue(key, x, depth + 1))
  if (v && typeof v === 'object') {
    const o: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(v)) o[redact(k)] = cleanValue(k, x, depth + 1)
    return o
  }
  return v
}

/**
 * One event as it may leave the Mac: every value is cleaned with its name (see `cleanValue`), and a secret used as a name goes too. The
 * identifier fields are set aside first and put back after, so a Vertex `toolu_vrtx_...` id or a uuid still pairs a call with its result.
 * The ids Talos makes inside a `read_inbound` call and its result are kept too (trace-ids.ts).
 * If an event cannot be cleaned, only its identifiers go out, marked `redacted`: never the raw event. The file on disk is untouched.
 */
export function redactEvent<T extends object>(ev: T): T {
  const src = ev as Record<string, unknown>
  const ids: Record<string, unknown> = {}
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(src)) {
    if ((ID_FIELDS as readonly string[]).includes(k) && (typeof v === 'string' || typeof v === 'number'))
      ids[k] = plainId(v) ? v : '[redacted]'
    else rest[k] = v
  }
  try {
    const { output } = rest
    // a text output is cleaned by itself below; the empty text keeps its place among the fields
    const clean = cleanValue('', typeof output === 'string' ? { ...rest, output: '' } : rest, 0) as Record<
      string,
      unknown
    >
    if (typeof output === 'string') clean.output = cleanOutput(output, (text) => cleanValue('output', text, 1))
    const ack = ackBatchOf(src.toolName, src.input)
    if (ack) clean.input = { ...(clean.input as Record<string, unknown>), ack_batch: ack }
    return { ...clean, ...ids } as T
  } catch {
    return { kind: src.kind, at: src.at, seq: src.seq, redacted: true } as unknown as T
  }
}

const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v))

/**
 * The page after redaction, measured again: a redacted value can be longer than the secret it replaced, so a dense page may no longer fit
 * the budget the store cut it to. Events go from the far end (the newest of a forward page, the oldest of a backward one) until it fits,
 * and the cursor says more is kept there.
 */
function fit<E extends object>(events: E[], budget: number, backward: boolean): { events: E[]; trimmed: boolean } {
  const out = events.map((e) => redactEvent(e))
  let total = out.reduce((n, e) => n + bytesOf(e), 0)
  let trimmed = false
  while (total > budget && out.length > 1) {
    const gone = backward ? out.shift() : out.pop()
    total -= bytesOf(gone)
    trimmed = true
  }
  return { events: out, trimmed }
}

export function threadTraceService(home: string, now: () => number = Date.now, mainSdk = false): ThreadTraceService {
  const store = new TraceStore({ home, now })
  const main = mainTraceStore({ home, now })
  const hasMain = () => mainSdk || existsSync(tracePath(mainSessionHome(home), 'main'))
  return {
    // offered while some thread is on the SDK (read now: the owner may flip one on or off at any time)
    get mainAvailable() {
      return hasMain()
    },
    get available() {
      return hasMain() || sdkThreadIds(home).length > 0
    },
    page(f) {
      const isMain = f.thread_id === 'main' && hasMain()
      const source = isMain ? main : store
      if (!isMain && !sdkThreadIds(home).includes(f.thread_id))
        return { thread_id: f.thread_id, events: [], next_seq: f.after_seq, has_more: false }
      const asked = f.before_seq !== undefined || f.live === true
      // the streaming text counts against the same budget as the page, so the two together stay under the frame limit
      const live = f.live
        ? liveItems(source, isMain ? mainSessionHome(home) : home, f.thread_id, now()).map((e) => redactEvent(e))
        : undefined
      const liveBytes = live ? Buffer.byteLength(JSON.stringify(live)) : 0
      const raw = source.page(
        f.thread_id,
        f.after_seq,
        f.limit,
        Math.max(0, PAGE_BUDGET_BYTES - liveBytes),
        f.before_seq,
      )
      const backward = f.before_seq !== undefined
      const cut = fit(raw.events, Math.max(0, PAGE_BUDGET_BYTES - bytesOf(live ?? [])), backward)
      const p = {
        ...raw,
        events: cut.events,
        next_seq: !backward && cut.trimmed ? (cut.events[cut.events.length - 1]?.seq ?? raw.next_seq) : raw.next_seq,
        has_more: raw.has_more || (!backward && cut.trimmed),
        prev_seq: backward && cut.trimmed ? (cut.events[0]?.seq ?? raw.prev_seq) : raw.prev_seq,
        has_older: raw.has_older || (backward && cut.trimmed),
      }
      // an older app never sends the new fields, so it never gets them back; a newer one gets all three
      if (!asked) return { thread_id: f.thread_id, events: p.events, next_seq: p.next_seq, has_more: p.has_more }
      return {
        thread_id: f.thread_id,
        events: p.events,
        next_seq: p.next_seq,
        has_more: p.has_more,
        prev_seq: p.prev_seq ?? 0,
        has_older: p.has_older ?? false,
        ...(live ? { live } : {}),
      }
    },
  }
}

/** The text the runner is streaming now, as unkept items past the newest kept seq (the runner is another process: its live file). */
function liveItems(store: TraceStore, home: string, thread: string, nowMs: number) {
  const found = readLive(home, thread, nowMs).slice(0, THREAD_TRACE_LIVE_MAX)
  if (found.length === 0) return []
  const each = Math.floor(LIVE_BUDGET_BYTES / found.length)
  const texts = found.map((t) => cutBytes(t, each).text)
  const seq = store.nextSeq(thread)
  const at = new Date(nowMs).toISOString()
  return texts.map((text) => ({
    seq,
    at,
    kind: 'assistant_message',
    type: 'assistant_message',
    status: 'running',
    streaming: true,
    text,
  }))
}
