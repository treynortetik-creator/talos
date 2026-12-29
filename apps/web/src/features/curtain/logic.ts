// "Behind the curtain": what the sheet lists and how a page is merged into it. Pure functions, no React: the sheet (CurtainSheet.tsx)
// and its polling (tail.ts) are tested apart from this. Everything shown is plain words for the owner: a tool call is its name and
// one short line (a path, a command), a result is capped, and no item is ever shown as raw JSON. Text from the agent is data: it is
// rendered as text, never as markup.
import { toolPhrase } from '../../lib/plainWords.ts'
import type { TraceRaw } from '../../lib/traceClient.ts'
import { commandWords } from './commandWords.ts'

export const FIRST_PAGE = 50
export const OLDER_PAGE = 50
export const TAIL_PAGE = 100
export const TAIL_MS = 2000
/** A tool result shows this many characters; a message this many. The rest is a "…" (the bridge keeps its own, larger cap). */
export const RESULT_SHOW_CHARS = 600
export const MESSAGE_SHOW_CHARS = 4000
export const SUMMARY_CHARS = 160

export type RowKind =
  | 'you'
  | 'agent'
  | 'interrupted'
  | 'tool'
  | 'result'
  | 'ask'
  | 'question'
  | 'turn'
  | 'start'
  | 'compact'
  | 'error'
  | 'other'

export type Chip = { text: string; tone: 'wait' | 'ok' | 'bad' | 'plain' }

const detailsOf = (...parts: Array<string | undefined>): string => parts.filter(Boolean).join('\n')

export type Row = {
  key: string
  seq: number
  at: string
  kind: RowKind
  label: string
  /** The line under the label (a message, a tool's one-line summary, a capped result). Plain text. */
  text?: string
  /** A tool's name with what went in or came out: shown only when the owner asks. */
  details?: string
  /** The text was cut for the sheet. */
  cut?: boolean
  chip?: Chip
  /** Still streaming: not kept yet. */
  live?: boolean
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

/** A row's time of day, with seconds; empty for an unreadable time. */
export function time(at: string): string {
  const d = new Date(at)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function cap(text: string, max: number): { text: string; cut: boolean } {
  const chars = [...text]
  return chars.length <= max ? { text, cut: false } : { text: `${chars.slice(0, max).join('')}…`, cut: true }
}

const SUMMARY_KEYS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt'] as const

/** One short line about what a tool was asked to do: a known field of its input, never the whole input. */
export function toolSummary(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  for (const k of SUMMARY_KEYS) {
    const v = str((input as Record<string, unknown>)[k])
    if (v) return cap(v.replace(/\s+/g, ' ').trim(), SUMMARY_CHARS).text
  }
  return undefined
}

export type Ask = 'pending' | 'accept' | 'acceptForSession' | 'decline' | 'cancel'
const ASKS: readonly string[] = ['pending', 'accept', 'acceptForSession', 'decline', 'cancel']
const asAsk = (v: unknown): Ask | undefined => (typeof v === 'string' && ASKS.includes(v) ? (v as Ask) : undefined)

export function askChip(a: Ask): Chip {
  switch (a) {
    case 'pending':
      return { text: 'Waiting for you', tone: 'wait' }
    case 'accept':
      return { text: 'You allowed it', tone: 'ok' }
    case 'acceptForSession':
      return { text: 'You allowed it for this session', tone: 'ok' }
    case 'decline':
      return { text: 'You said no', tone: 'bad' }
    case 'cancel':
      return { text: 'Canceled', tone: 'bad' }
  }
}

/** A refused or cancelled request did not happen: its line must not read as if it had. */
const asked = (label: string, ask: Ask | undefined): string =>
  ask === 'decline' || ask === 'cancel' ? `Asked first: ${label}` : label

/** Where each tool call stands, by its id: the last word on its ask in the items given (a call line, or an ask line, whichever is later). */
export function askStates(items: readonly TraceRaw[]): Map<string, Ask> {
  const m = new Map<string, Ask>()
  for (const e of items) {
    const id = str(e.toolUseId)
    if (!id) continue
    if (e.type === 'tool') {
      const a = asAsk(e.approval)
      if (a) m.set(id, a)
    } else if (e.type === 'approval_request' && e.by !== 'talos') {
      m.set(id, asAsk(e.decision) ?? 'pending')
    }
  }
  return m
}

/** The name of each tool call by its id, so a result line (which names the call by id only) can say what it is the result of. */
function toolNames(items: readonly TraceRaw[]): Map<string, string> {
  const m = new Map<string, string>()
  for (const e of items) {
    const id = str(e.toolUseId)
    const name = str(e.toolName)
    if (e.type === 'tool' && id && name) m.set(id, name)
  }
  return m
}

const secs = (ms: unknown) => (typeof ms === 'number' && ms >= 0 ? ` in ${Math.max(1, Math.round(ms / 1000))} s` : '')

export function toRow(e: TraceRaw, asks: Map<string, Ask>, names: Map<string, string>, liveIndex?: number): Row {
  const base = { key: liveIndex !== undefined ? `live-${liveIndex}` : `s${e.seq}`, seq: e.seq, at: e.at }
  const type = str(e.type) ?? e.kind
  const id = str(e.toolUseId)
  switch (type) {
    case 'user_message': {
      const c = cap(str(e.text) ?? '', MESSAGE_SHOW_CHARS)
      return { ...base, kind: 'you', label: 'You', text: c.text, cut: c.cut || e.truncated === true }
    }
    case 'assistant_message': {
      const c = cap(str(e.text) ?? '', MESSAGE_SHOW_CHARS)
      const cut = c.cut || e.truncated === true
      if (liveIndex !== undefined || e.streaming === true)
        return {
          ...base,
          kind: 'agent',
          label: 'Agent',
          text: c.text,
          cut,
          live: true,
          chip: { text: 'Writing', tone: 'plain' },
        }
      if (e.status === 'interrupted')
        return {
          ...base,
          kind: 'interrupted',
          label: 'Agent',
          text: c.text,
          cut,
          chip: { text: 'Interrupted', tone: 'bad' },
        }
      return { ...base, kind: 'agent', label: 'Agent', text: c.text, cut }
    }
    case 'tool': {
      const name = str(e.toolName)
      if (name) {
        const ask = id ? asks.get(id) : undefined
        const summary = toolSummary(e.input)
        return {
          ...base,
          kind: 'tool',
          label: asked(toolPhrase(name), ask),
          details: detailsOf(name, summary),
          ...(ask ? { chip: askChip(ask) } : {}),
        }
      }
      const was = id ? names.get(id) : undefined
      const c = cap(str(e.output) ?? '', RESULT_SHOW_CHARS)
      const failed = e.isError === true || e.status === 'failed'
      return {
        ...base,
        kind: 'result',
        label: was ? toolPhrase(was) : 'Result',
        ...(was || c.text ? { details: detailsOf(was, c.text) } : {}),
        cut: c.cut || e.outputTruncated === true,
        chip: failed ? { text: 'Failed', tone: 'bad' } : { text: 'Done', tone: 'ok' },
      }
    }
    case 'approval_request': {
      const ask = asAsk(e.decision) ?? (id ? asks.get(id) : undefined) ?? 'pending'
      const tool = str(e.tool)
      const free = e.by === 'talos'
      const said = str(e.prompt) ?? (free ? str(e.reason) : undefined)
      const prompt = said ? cap(said, SUMMARY_CHARS * 2).text : undefined
      return {
        ...base,
        kind: 'ask',
        label: tool ? asked(toolPhrase(tool), ask) : 'Asked for permission',
        ...(tool || prompt ? { details: detailsOf(tool, prompt) } : {}),
        chip: free ? { text: 'You weren’t asked', tone: 'ok' } : askChip(ask),
      }
    }
    case 'user_input_request':
      return {
        ...base,
        kind: 'question',
        label: 'Asked you a question',
        chip: e.answers ? { text: 'Answered', tone: 'ok' } : { text: 'Waiting for you', tone: 'wait' },
      }
    case 'turn_result': {
      // older events carry only isError; newer ones also say so in their normalized status
      const failed = e.isError === true || e.status === 'failed'
      return {
        ...base,
        kind: 'turn',
        label: failed ? 'Turn ended with an error' : `Turn finished${secs(e.durationMs)}`,
        chip: failed ? { text: 'Failed', tone: 'bad' } : { text: 'Done', tone: 'ok' },
      }
    }
    case 'session_init':
      return { ...base, kind: 'start', label: 'Session started' }
    case 'compact_boundary': {
      if (e.status === 'running') return { ...base, kind: 'compact', label: 'Compacting the conversation' }
      if (e.status === 'failed') return { ...base, kind: 'compact', label: 'Compacting the conversation did not work' }
      const pre = typeof e.preTokens === 'number' ? e.preTokens : undefined
      const post = typeof e.postTokens === 'number' ? e.postTokens : undefined
      const sizes = pre !== undefined && post !== undefined ? `From ${pre} to ${post} tokens.` : undefined
      return {
        ...base,
        kind: 'compact',
        label:
          e.trigger === 'manual' ? 'You compacted the conversation' : 'The conversation was compacted to make room',
        ...(sizes ? { text: sizes } : {}),
      }
    }
    case 'error': {
      const c = cap(str(e.text) ?? '', MESSAGE_SHOW_CHARS)
      return { ...base, kind: 'error', label: 'Error', text: c.text, chip: { text: 'Failed', tone: 'bad' } }
    }
    default:
      // a kind from a newer bridge: one plain row, never the item's fields
      return { ...base, kind: 'other', label: 'Another step' }
  }
}

/**
 * An ask is kept as one line per state (waiting, then the answer), all with the same `requestId`. The sheet shows it once: at the place
 * of its first line, with the fields of the latest. A line with no `requestId` (an older bridge's) stands alone.
 */
export function collapseAsks(items: readonly TraceRaw[]): TraceRaw[] {
  const first = new Map<string, number>()
  const out: TraceRaw[] = []
  for (const e of items) {
    const rid = e.type === 'approval_request' ? str(e.requestId) : undefined
    if (!rid) {
      out.push(e)
      continue
    }
    const at = first.get(rid)
    if (at === undefined) {
      first.set(rid, out.length)
      out.push(e)
    } else {
      const was = out[at] as TraceRaw
      out[at] = { ...was, ...e, seq: was.seq, at: was.at }
    }
  }
  return out
}

/** The rows of the kept items (oldest first) and then the streaming ones. */
export function toRows(items: readonly TraceRaw[], live: readonly TraceRaw[]): Row[] {
  const asks = askStates(items)
  const names = toolNames(items)
  return [
    ...collapseAsks(items).map((e) => toRow(e, asks, names)),
    ...live.map((e, index) => toRow(e, asks, names, index)),
  ]
}

// ---- the working line's one-liner ----

/**
 * A command in everyday words: what it is known to do, else the list's phrase for a command. Never the command, and not the
 * agent's description of it either: that may name a path or a tool.
 */
function commandVerb(input: unknown): string {
  const i = input && typeof input === 'object' ? (input as Record<string, unknown>) : {}
  return commandWords(str(i.command) ?? '') || toolPhrase('Bash')
}

/**
 * What the agent is doing right now, for the working line: the streaming reply, else the newest tool call without a result yet.
 * `waiting`: that call is waiting for the owner's answer (the line stops pulsing). Nothing when the trace says nothing usable.
 * Label order after pingdotgg/t3code apps/web/src/components/chat/MessagesTimeline.logic.ts (MIT, Copyright (c) 2026 T3 Tools Inc.).
 */
export function liveActivity(
  items: readonly TraceRaw[],
  live: readonly TraceRaw[],
): { text: string; waiting: boolean } | undefined {
  // a call or an ask from before the newest start or end of a turn was broken off: it is not going on now
  const ended = items.findLastIndex((e) => e.type === 'turn_result' || e.type === 'session_init')
  const now = items.slice(ended + 1)
  const waiting = [...askStates(now).values()].includes('pending')
  const last = now.at(-1)
  if (last?.type === 'compact_boundary' && last.status === 'running')
    return { text: 'Compacting the conversation', waiting }
  if (live.some((e) => e.type === 'assistant_message' && str(e.text))) return { text: 'Writing the reply', waiting }
  const done = new Set<string>()
  for (const e of now) {
    const id = str(e.toolUseId)
    if (e.type === 'tool' && id && !str(e.toolName)) done.add(id)
  }
  for (let i = now.length - 1; i >= 0; i--) {
    const e = now[i] as TraceRaw
    const id = str(e.toolUseId)
    const name = str(e.toolName)
    if (e.type !== 'tool' || !name || (id && done.has(id))) continue
    const words = name === 'Bash' ? commandVerb(e.input) : toolPhrase(name)
    return { text: words, waiting }
  }
  return undefined
}

// ---- the sheet's state ----

export type CurtainState = {
  items: TraceRaw[]
  live: TraceRaw[]
  /** More is kept before the first item. */
  hasOlder: boolean
  /** Never asked, or asked and no answer yet. */
  phase: 'loading' | 'ready' | 'failed'
  /** A failure to show: the first load failed, or a later poll did (the list stays). */
  error: string | null
  loadingOlder: boolean
}

export const initialCurtain = (): CurtainState => ({
  items: [],
  live: [],
  hasOlder: false,
  phase: 'loading',
  error: null,
  loadingOlder: false,
})

/** Items merged by seq: one per seq, oldest first. A later copy of a seq wins. */
export function mergeItems(have: readonly TraceRaw[], more: readonly TraceRaw[]): TraceRaw[] {
  const m = new Map<number, TraceRaw>()
  for (const e of have) m.set(e.seq, e)
  for (const e of more) m.set(e.seq, e)
  return [...m.values()].sort((a, b) => a.seq - b.seq)
}

export type CurtainAction =
  | { type: 'first'; items: TraceRaw[]; hasOlder: boolean; live: TraceRaw[] }
  | { type: 'newer'; items: TraceRaw[]; live: TraceRaw[] }
  | { type: 'older'; items: TraceRaw[]; hasOlder: boolean }
  | { type: 'olderStart' }
  | { type: 'failed'; error: string; older?: boolean }
  | { type: 'reset' }

export function curtainReducer(s: CurtainState, a: CurtainAction): CurtainState {
  switch (a.type) {
    case 'reset':
      return initialCurtain()
    case 'first':
      return { ...s, phase: 'ready', error: null, items: mergeItems([], a.items), hasOlder: a.hasOlder, live: a.live }
    case 'newer':
      return { ...s, phase: 'ready', error: null, items: mergeItems(s.items, a.items), live: a.live }
    case 'olderStart':
      return { ...s, loadingOlder: true }
    case 'older':
      return { ...s, loadingOlder: false, error: null, items: mergeItems(s.items, a.items), hasOlder: a.hasOlder }
    case 'failed':
      // the first load failing is the whole sheet failing; a later failure keeps what is shown
      return s.items.length === 0 && s.phase !== 'ready'
        ? { ...s, phase: 'failed', error: a.error, loadingOlder: false }
        : { ...s, error: a.error, loadingOlder: a.older ? false : s.loadingOlder }
  }
}

/**
 * Seqs go up by one, so a forward page with a gap in it, or one that starts past the last seq the sheet has, missed an item (the file was
 * rolled while the bridge read it): the sheet asks again. `after` 0 is a trace read from its start: no first-item check.
 */
export function hasHole(after: number, items: readonly TraceRaw[]): boolean {
  for (let i = 1; i < items.length; i++)
    if ((items[i] as TraceRaw).seq !== (items[i - 1] as TraceRaw).seq + 1) return true
  return after > 0 && items.length > 0 && (items[0] as TraceRaw).seq !== after + 1
}

/** How many times a page with a hole is asked for again before it is taken as it is (the gap may be real, e.g. pruned lines). */
export const HOLE_RETRIES = 2

export const lastSeq = (items: readonly TraceRaw[]): number => items[items.length - 1]?.seq ?? 0
export const firstSeq = (items: readonly TraceRaw[]): number => items[0]?.seq ?? 0
