// Why a thread session's agent stopped, read from the end of its transcript (plain code: no model, no network). One answer per stop:
//   refused     the last record is a refusal (session-error-watch.ts `classify`)
//   error       the last record is an API error, in that file's kinds; a usage limit is NOT one (another path owns it: 'none' here)
//   question    the agent is waiting on the owner:
//                 ask   the last record is an AskUserQuestion tool_use, so no tool_result has come back for it
//                 text  the last record ended the turn (end_turn or stop_sequence) with a text block whose LAST paragraph ends in `?`
//                       (after trailing spaces, closing brackets and markdown emphasis); the record is the file's last, so no tool_use
//                       follows it. A `?` in code (inline or fenced) or just inside a closing quote is not one. Conservative on purpose:
//                       a question mid-reply, or one followed by a closing remark, is not one.
//   stuck       the agent is not getting anywhere:
//                 repeat  the same tool call with the same result (name, input and result content hashed) REPEAT_N times in a row
//                         in the current turn, twice that while the session reads busy; a call still waiting on its result is not counted.
//                         A caller that reads only the file's end reads further back while `runMayStartEarlier` says so.
//                 tool    the last record is a tool_use with no result and the step has been quiet STUCK_MS (or the session exited)
//                 cut     the last record is an assistant reply with stop_reason null or max_tokens and nothing after it. UNPROVEN:
//                         no real Claude Code 2.1.332 record has either (each block record carries the reply's final stop_reason);
//                         kept because it is harmless, until a real cut turn shows what it writes.
//   none        a normal end, or a turn still going
// Sidechain records and every record kind but user and assistant are skipped, as in lastConversationRecord.
import { createHash } from 'node:crypto'
import { classify, type Found } from './session-error-watch.ts'

/**
 * Twelve identical calls with identical results in a row. Measured on real runs (327 transcripts, main sessions and subagents): an
 * honest wait-poll whose output does not move repeats the same call and result up to 11 times; one whose output moves is never a run
 * here, because the result is hashed too. While the session reads busy, the turn is plainly still going: 2 * REPEAT_N then.
 */
export const REPEAT_N = 12
/** While busy: a run this long, not REPEAT_N. */
export const REPEAT_BUSY_N = 2 * REPEAT_N
/**
 * A tool_use with no result, the step quiet this long: thirty minutes. On real runs an honest Bash step ran up to 14 minutes with no
 * owner prompt in between (so Claude Code's own limit is not ten minutes); this is about twice that. Time a permission prompt held the
 * step, or the bridge was asleep, is not counted (stop-watch.ts). Tools that run long by design are left out (LONG_TOOLS).
 */
export const STUCK_MS = 30 * 60_000
/** Tools whose result honestly comes much later: a subagent writes to its own file while it works, and a question waits on the owner. */
const LONG_TOOLS = new Set(['Agent', 'Task', 'AskUserQuestion'])
const ASK_TOOL = 'AskUserQuestion'
/** A turn that ended normally (Claude Code writes the reply's final stop_reason on every block record). */
const ENDED = new Set(['end_turn', 'stop_sequence'])

type Row = Record<string, unknown>
const isObj = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export type StopKind = 'refused' | 'error' | 'question' | 'stuck' | 'none'
export type StopReason =
  | { kind: 'refused' | 'error'; uuid: string; at: number | undefined; error: Omit<Found, 'uuid' | 'at'> }
  | { kind: 'question'; how: 'ask' | 'text'; uuid: string; at: number | undefined }
  | {
      kind: 'stuck'
      how: 'repeat' | 'tool' | 'cut'
      uuid: string
      at: number | undefined
      count?: number
      /** A repeat: every record of the run in these lines, newest first. */
      uuids?: string[]
    }
  /** `recheckInMs`: a tool_use still inside the stuck window; look again then. */
  | { kind: 'none'; recheckInMs?: number }

/** The kind as one word, `error:<kind>` for errors (logs and tests). */
export const stopLabel = (r: StopReason): string => (r.kind === 'error' ? `error:${r.error.kind}` : r.kind)

export type StopInput = {
  /** How long the file has been unchanged (ms). */
  quietMs: number
  /** The session's process has exited: a tool_use without a result will never get one. */
  exited?: boolean
  /** workers.json says the session is in a turn: a repeat needs REPEAT_BUSY_N. */
  busy?: boolean
}

type Rec = { row: Row; msg: Row; blocks: Row[] }

/** The main chain's user and assistant records, oldest first. */
function conversation(lines: readonly string[]): Rec[] {
  const out: Rec[] = []
  for (const line of lines) {
    if (!line) continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObj(row) || (row.type !== 'user' && row.type !== 'assistant') || row.isSidechain === true) continue
    const msg = isObj(row.message) ? row.message : {}
    const blocks = Array.isArray(msg.content) ? msg.content.filter(isObj) : []
    out.push({ row, msg, blocks })
  }
  return out
}

const atOf = (row: Row): number | undefined => {
  const ts = typeof row.timestamp === 'string' ? Date.parse(row.timestamp) : Number.NaN
  return Number.isFinite(ts) ? ts : undefined
}

/** A key's order never changes the hash. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (isObj(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(v[k])}`)
      .join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
export const callHash = (name: string, input: unknown, result?: unknown): string =>
  createHash('sha256')
    .update(name)
    .update('\0')
    .update(stable(input))
    .update('\0')
    .update(stable(result))
    .digest('hex')
    .slice(0, 16)

/** A record the owner (or a channel) typed: the start of a turn. A tool_result, or a meta record, is not one. */
const isPrompt = (r: Rec): boolean =>
  r.row.type === 'user' &&
  r.row.isMeta !== true && // text Claude Code adds inside a turn (a skill's body, a hook's note)
  (typeof r.msg.content === 'string' || (r.blocks.length > 0 && r.blocks.every((b) => b.type !== 'tool_result')))

/**
 * The last paragraph of a reply ends by asking something (see the header). The last paragraph ends where the text ends, so this is
 * the text's own end: a `?` anywhere earlier, even in that paragraph, is not a question to the owner.
 */
export function endsWithQuestion(text: string): boolean {
  // a fenced block is dropped (one left open at the end too). Inline code needs nothing: its closing backtick is not stripped, so a
  // `?` inside it never ends the text. Nor is a closing quote: a `?` right before one is quoted text ("is it ready?"), not a question.
  const prose = text.replace(/```[\s\S]*?(```|$)/g, ' ')
  return prose.replace(/[\s*_)\]]+$/u, '').endsWith('?')
}

/** Each tool_use id's result content in these records. */
function resultsOf(recs: readonly Rec[]): Map<string, unknown> {
  const out = new Map<string, unknown>()
  for (const r of recs)
    if (r.row.type === 'user')
      for (const b of r.blocks)
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') out.set(b.tool_use_id, b.content)
  return out
}

/**
 * The run of identical calls with identical results that ends the current turn: its records (newest first), and whether it is `open`:
 * nothing in these records ends it (another call, a prompt, a turn's end), so it may start before them.
 */
function repeatRun(recs: readonly Rec[]): { count: number; run: Rec[]; open: boolean } {
  const results = resultsOf(recs)
  let want: string | undefined
  let count = 0
  const run: Rec[] = []
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i] as Rec
    if (isPrompt(r)) return { count, run, open: false }
    if (r.row.type !== 'assistant') continue
    if (ENDED.has(str(r.msg.stop_reason) ?? '')) return { count, run, open: false } // the run is in an earlier turn
    const uses = r.blocks.filter((b) => b.type === 'tool_use')
    for (let j = uses.length - 1; j >= 0; j--) {
      const u = uses[j] as Row
      const id = str(u.id)
      // a call still waiting on its result is not part of a run: only finished calls with the same answer are a loop
      if (want === undefined && (id === undefined || !results.has(id))) continue
      const h = callHash(str(u.name) ?? '', u.input, id === undefined ? undefined : results.get(id))
      if (want === undefined) want = h
      else if (h !== want) return { count, run, open: false }
      count++
      if (run[run.length - 1] !== r) run.push(r)
    }
  }
  return { count, run, open: true }
}

/** May the run of identical calls at the end of these lines (a file's end) have started before them? */
export const runMayStartEarlier = (lines: readonly string[]): boolean => repeatRun(conversation(lines)).open

export function classifyStop(lines: readonly string[], input: StopInput): StopReason {
  const recs = conversation(lines)
  const last = recs[recs.length - 1]
  if (!last) return { kind: 'none' }
  const uuid = str(last.row.uuid)
  if (!uuid) return { kind: 'none' }
  const at = atOf(last.row)
  if (last.row.type === 'assistant') {
    const c = classify(last.row)
    if (c === 'skip') return { kind: 'none' } // a usage limit: its own path
    if (c) return { kind: c.kind === 'refusal' ? 'refused' : 'error', uuid, at, error: c }
  }
  const tail = last.blocks[last.blocks.length - 1]
  const toolName = last.row.type === 'assistant' && tail?.type === 'tool_use' ? (str(tail.name) ?? '') : undefined
  if (toolName === ASK_TOOL) return { kind: 'question', how: 'ask', uuid, at }
  const { count, run } = repeatRun(recs)
  const first = run[run.length - 1]
  const firstUuid = str(first?.row.uuid)
  if (first && firstUuid && count >= (input.busy ? REPEAT_BUSY_N : REPEAT_N)) {
    const uuids = run.flatMap((r) => str(r.row.uuid) ?? [])
    return { kind: 'stuck', how: 'repeat', uuid: firstUuid, at: atOf(first.row), count, uuids }
  }
  if (toolName !== undefined) {
    if (LONG_TOOLS.has(toolName)) return { kind: 'none' }
    if (input.exited || input.quietMs >= STUCK_MS) return { kind: 'stuck', how: 'tool', uuid, at }
    return { kind: 'none', recheckInMs: STUCK_MS - input.quietMs }
  }
  if (last.row.type !== 'assistant') return { kind: 'none' }
  const stop = last.msg.stop_reason
  if (stop === null || stop === undefined || stop === 'max_tokens') return { kind: 'stuck', how: 'cut', uuid, at }
  if (ENDED.has(str(stop) ?? '') && tail?.type === 'text' && endsWithQuestion(str(tail.text) ?? ''))
    return { kind: 'question', how: 'text', uuid, at }
  return { kind: 'none' }
}
