// Why a thread session's agent stopped, read from the end of its transcript (plain code: no model, no network). One answer per stop.
// Numbers marked (Mac data) are from the check of 8,344 real transcripts (3,121 main, 5,223 subagent, 22 GB), file
// thresholds-delphi-mac.md in the stop-reasons specs; (real runs) from the earlier 327-transcript check.
//   refused     the last record is a refusal (session-error-watch.ts `classify`)
//   error       the last record is an API error, in that file's kinds; a usage limit is NOT one (another path owns it: 'none' here)
//   question    the agent is waiting on the owner:
//                 ask   the last record is an AskUserQuestion tool_use, so no tool_result has come back for it
//                 text  the last record ended the turn (end_turn or stop_sequence) with a text block whose LAST paragraph ends in `?`
//                       (after trailing spaces, closing brackets and markdown emphasis); the record is the file's last, so no tool_use
//                       follows it. A `?` in code (inline or fenced) or just inside a closing quote is not one. Conservative on purpose:
//                       a question mid-reply, or one followed by a closing remark, is not one.
//   stuck       the agent is not getting anywhere. `quiet` is how long the file has not changed; "exited" is the session's process gone.
//                 how            what it is                                                          when
//                 repeat         the same tool call with the same result (name, input, result       REPEAT_N (12), twice that while busy
//                                hashed) in a row in the current turn. A call counts only if its
//                                step took under REPEAT_STEP_MAX_MS (10 s) and it began within
//                                REPEAT_GAP_MAX_MS (30 s) of the last result: time must not pass
//                                inside a run, so a poll that sleeps, or a slow check, is not one.
//                                Screen tools and browser screenshots are never counted
//                                (REPEAT_EXEMPT). Mac data: the runs of 12+ were three subagent
//                                Bash polls (19, 19, 12) and one screen_key run (16); longest
//                                honest run under the time rules: none. Real runs: longest 8.
//                 tool           a tool_use of this turn has no result (the last record is it, or    quiet STUCK_MS (30 min) or exited;
//                                a result of a parallel call came back and another is pending)       Agent, Task: LONG_TOOL_CAP_MS (2 h)
//                 no_reply_tool  the last record is a tool_result and the assistant never wrote     quiet STUCK_MS or exited
//                                after it (no other call pending)
//                 no_reply_prompt the last record is a typed prompt (a turn start), no reply         quiet STUCK_MS or exited
//                 no_reply_notice the last record is a "background task finished" notice (not the    quiet STUCK_MS or exited
//                                owner's message), and the agent did not carry on
//                 (a reply part-written when the file went quiet while the pane still draws, `busy`, is told as no_reply_stream after
//                 STUCK_MS: a hung stream. Records written after compacting are no prompt. A background Agent or Bash gets STUCK_MS too.)
//                 Known gap, agreed: a loop of the same SLOW or failing step (each step 10 s or more, or a sleep between calls) is
//                 never a repeat; it is caught as a tool step with no result only if one hangs. Not a bug.
//                 cut            the last record is an assistant reply with stop_reason null or     quiet CUT_QUIET_MS (2 min) or exited,
//                                max_tokens. Main chain only. Mac data: Claude Code writes null     main chain only
//                                mid-stream (109,040 records) and 98 SUBAGENT files end on null;
//                                no main file does. So a turn still streaming is never cut, and
//                                a sidechain or subagent record is never judged.
//               Why those windows: Bash gets no longer window than another tool. The Mac steps of 151, 144 and 51 min in main sessions were
//               a laptop asleep (one August transcript, no timeout set, the whole machine silent), and Talos sets no Bash timeout. Sleep
//               never counts as stuck time anyway: stop-watch.ts measures quiet only while awake (a gap in its polls starts every window
//               again) and while no prompt holds the step. The longest Agent call that returned took 24 min, so a subagent gets 2 h. A
//               call run in the background (Bash or Agent) returns at once, so its missing result is a real stall (the normal window);
//               a background shell's later output arrives as a new user record, not a tool_result. Other tools have run past 30 min too
//               (a Read of 67 min in a subagent, an access request of 108 min in Main): kept at STUCK_MS on purpose; a rare late line is
//               the price.
//   none        a normal end, or a turn still going. `recheckInMs`: a stop still inside its window; look again then.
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
/** A call joins a run only if its own step (tool_use to tool_result) took less than this (Mac data: a polling loop's steps are slower). */
export const REPEAT_STEP_MAX_MS = 10_000
/** ...and only if it began no more than this after the previous call's result: a sleep between checks breaks the run. */
export const REPEAT_GAP_MAX_MS = 30_000
/**
 * Tools whose repeats are normal and never a loop. Mac data: one main-session run of 16 identical screen_key calls was a false hit.
 * The tool's own name is what follows the last `__` of an MCP name. A name starts with a prefix, or ends with a suffix, listed here.
 */
const REPEAT_EXEMPT = { prefixes: ['screen_'], suffixes: ['browser_take_screenshot'] } as const
/**
 * Tools whose call and result END a turn: a structured-output subagent finishes by calling StructuredOutput, and its result is the
 * last record. Mac data (v2 run): of 601 subagent files ending on a tool result, 584 ended on a StructuredOutput result. Never a
 * no-reply or a stuck step.
 */
const FINAL_TOOLS = new Set(['StructuredOutput'])
/**
 * A tool_use with no result, the step quiet this long: thirty minutes. On real runs an honest Bash step ran up to 14 minutes with no
 * owner prompt in between (so Claude Code's own limit is not ten minutes); this is about twice that. Time a permission prompt held the
 * step, or the bridge was asleep, is not counted (stop-watch.ts). Tools that run long by design have their own windows (below).
 */
export const STUCK_MS = 30 * 60_000
/** A subagent call (Agent, Task) is left alone this long: it writes to its own file while it works. A dead one would otherwise exempt its parent forever. */
export const LONG_TOOL_CAP_MS = 2 * 3600_000
/** A reply with stop_reason null or max_tokens is cut only after the file has been quiet this long (a streaming reply carries null). */
export const CUT_QUIET_MS = 2 * 60_000
const ASK_TOOL = 'AskUserQuestion'
const LONG_TOOLS = new Set(['Agent', 'Task'])
/** A turn that ended normally (Claude Code writes the reply's final stop_reason on every block record). */
const ENDED = new Set(['end_turn', 'stop_sequence'])
/** User text Claude Code writes that is not a message to answer: an interrupt note, a slash command and its output, a shell echo. */
const NO_REPLY_TEXT = /^\s*(\[Request interrupted by user|<command-name>|<command-message>|<local-command-|<bash-)/u

/** Claude Code's note that a background task finished: a user record, but not the owner's message. */
const TASK_NOTICE = /^\s*<task-notification>/u

type Row = Record<string, unknown>
const isObj = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export type StopKind = 'refused' | 'error' | 'question' | 'stuck' | 'none'
export type StuckHow =
  | 'repeat'
  | 'tool'
  | 'cut'
  | 'no_reply_tool'
  | 'no_reply_prompt'
  | 'no_reply_notice'
  | 'no_reply_stream'
export type StopReason =
  | { kind: 'refused' | 'error'; uuid: string; at: number | undefined; error: Omit<Found, 'uuid' | 'at'> }
  | { kind: 'question'; how: 'ask' | 'text'; uuid: string; at: number | undefined }
  | {
      kind: 'stuck'
      how: StuckHow
      uuid: string
      at: number | undefined
      /** When the assistant last answered before this turn began (ms), when it is in view: the card's Retry reads it. */
      prevAt?: number
      count?: number
      /** A `tool` stop: the window that fired (ms), so the line can say how long. */
      windowMs?: number
      /** A repeat: every record of the run in these lines, newest first. */
      uuids?: string[]
    }
  /** `recheckInMs`: a stop still inside its window; look again then. */
  | { kind: 'none'; recheckInMs?: number }

/** The kind as one word, `error:<kind>` for errors (logs and tests). */
export const stopLabel = (r: StopReason): string => (r.kind === 'error' ? `error:${r.error.kind}` : r.kind)

export type StopInput = {
  /** How long the file has been unchanged (ms). */
  quietMs: number
  /** The end of the turn being classified, when the supervisor reported it. */
  through?: number | undefined
  /** The session's process has exited: a tool_use without a result will never get one. */
  exited?: boolean
  /** workers.json says the session is in a turn: a repeat needs REPEAT_BUSY_N. */
  busy?: boolean
}

type Rec = { row: Row; msg: Row; blocks: Row[] }

/** The main chain's user and assistant records, oldest first. */
function conversation(lines: readonly string[], through?: number): Rec[] {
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
    if (through !== undefined && (atOf(row) ?? Number.NEGATIVE_INFINITY) > through) continue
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

/** The text of a user record (a string, or its text blocks joined). */
const userText = (r: Rec): string =>
  typeof r.msg.content === 'string' ? r.msg.content : r.blocks.map((b) => str(b.text) ?? '').join('\n')

/** Records Claude Code writes that are no message: text it adds inside a turn (a skill's body), and what it writes after compacting. */
const isAdded = (r: Rec): boolean =>
  r.row.isMeta === true || r.row.isCompactSummary === true || r.row.isVisibleInTranscriptOnly === true

/** A record the owner (or a channel) typed: the start of a turn. A tool_result, or an added record, is not one. */
const isPrompt = (r: Rec): boolean =>
  r.row.type === 'user' &&
  !isAdded(r) &&
  (typeof r.msg.content === 'string' || (r.blocks.length > 0 && r.blocks.every((b) => b.type !== 'tool_result')))

/** A tool_result's text: a string, or its text blocks joined. */
const resultText = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (isObj(b) ? (str(b.text) ?? '') : '')).join(' ') : ''

/** The tool's own name: what follows the last `__` of an MCP tool's name. */
const shortName = (name: string): string => {
  const i = name.lastIndexOf('__')
  return i < 0 ? name : name.slice(i + 2)
}
const repeatExempt = (name: string): boolean => {
  const s = shortName(name)
  return REPEAT_EXEMPT.prefixes.some((p) => s.startsWith(p)) || REPEAT_EXEMPT.suffixes.some((x) => s.endsWith(x))
}

/**
 * The last paragraph of a reply ends by asking something (see the header). The last paragraph ends where the text ends, so this is
 * the text's own end: a `?` anywhere earlier, even in that paragraph, is not a question to the owner.
 */
export function endsWithQuestion(text: string): boolean {
  let fence: string | undefined
  let tail = ''
  for (const line of text.split('\n')) {
    // a fence at any indent, or a list item's fence
    const [, marker, info = ''] = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+)?(`{3,}|~{3,})(.*)$/u.exec(line.trimEnd()) ?? []
    if (fence) {
      if (marker?.startsWith(fence) && !info) fence = undefined
    } else if (marker && (marker.startsWith('~') || !info.includes('`'))) {
      fence = marker
      tail = '' // a fenced block is content that follows any earlier question
    } else {
      // Closing backticks and quotes remain, so a ? inside inline code or quoted text cannot end the reply.
      tail = line.replace(/[\s*_)\]]+$/u, '') || tail
    }
  }
  return tail.endsWith('?')
}

type Result = { content: unknown; at: number | undefined }
/** Each tool_use id's result in these records. */
function resultsOf(recs: readonly Rec[]): Map<string, Result> {
  const out = new Map<string, Result>()
  for (const r of recs)
    if (r.row.type === 'user')
      for (const b of r.blocks)
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string')
          out.set(b.tool_use_id, { content: b.content, at: atOf(r.row) })
  return out
}

/**
 * The run of identical calls with identical results that ends the current turn: its records (newest first), and whether it is `open`:
 * nothing in these records ends it (another call, a prompt, a turn's end), so it may start before them. Time does not pass inside a
 * run (REPEAT_STEP_MAX_MS, REPEAT_GAP_MAX_MS) and exempt tools are never one.
 */
function repeatRun(recs: readonly Rec[]): { count: number; run: Rec[]; open: boolean } {
  const results = resultsOf(recs)
  let want: string | undefined
  let count = 0
  let newerStart: number | undefined // when the call counted last (the next one in time) began
  const run: Rec[] = []
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i] as Rec
    if (isPrompt(r)) return { count, run, open: false }
    if (r.row.type !== 'assistant') continue
    if (ENDED.has(str(r.msg.stop_reason) ?? '')) return { count, run, open: false } // the run is in an earlier turn
    const uses = r.blocks.filter((b) => b.type === 'tool_use')
    const start = atOf(r.row)
    for (let j = uses.length - 1; j >= 0; j--) {
      const u = uses[j] as Row
      const id = str(u.id)
      // a call still waiting on its result is not part of a run: only finished calls with the same answer are a loop
      if (want === undefined && (id === undefined || !results.has(id))) continue
      const name = str(u.name) ?? ''
      if (want === undefined && repeatExempt(name)) return { count: 0, run: [], open: false }
      const res = id === undefined ? undefined : results.get(id)
      const h = callHash(name, u.input, res?.content)
      if (want !== undefined && h !== want) return { count, run, open: false }
      const slow = start !== undefined && res?.at !== undefined && res.at - start >= REPEAT_STEP_MAX_MS
      const apart = newerStart !== undefined && res?.at !== undefined && newerStart - res.at > REPEAT_GAP_MAX_MS
      if (slow || apart) return { count, run, open: false }
      if (want === undefined) want = h
      count++
      newerStart = start
      if (run[run.length - 1] !== r) run.push(r)
    }
  }
  return { count, run, open: true }
}

/** Could an earlier read find the turn's records or the start of a repeated call sequence? */
export function runMayStartEarlier(lines: readonly string[], through?: number): boolean {
  const records = conversation(lines, through)
  return (through !== undefined && records.length === 0) || repeatRun(records).open
}

type Pending = { name: string; input: unknown; uuid: string; at: number | undefined }
/** The current turn's tool_uses that have no result yet, newest first. A turn starts at the last prompt and ends at an ended reply. */
function pendingUses(recs: readonly Rec[]): Pending[] {
  const results = resultsOf(recs)
  const out: Pending[] = []
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i] as Rec
    if (isPrompt(r) || (r.row.type === 'assistant' && ENDED.has(str(r.msg.stop_reason) ?? ''))) break
    if (r.row.type !== 'assistant') continue
    const uuid = str(r.row.uuid)
    for (let j = r.blocks.length - 1; j >= 0; j--) {
      const b = r.blocks[j] as Row
      const id = str(b.id)
      if (b.type === 'tool_use' && uuid && (id === undefined || !results.has(id)))
        out.push({ name: str(b.name) ?? '', input: b.input, uuid, at: atOf(r.row) })
    }
  }
  return out
}

/** How long a step with no result is left alone: its tool's window (see the header). Infinity: never stuck (a question). */
function windowOf(p: Pending): number {
  if (p.name === ASK_TOOL || FINAL_TOOLS.has(p.name)) return Number.POSITIVE_INFINITY
  // a call run in the background (Bash or Agent) returns at once: it has no long step to wait out
  if (isObj(p.input) && p.input.run_in_background === true) return STUCK_MS
  if (LONG_TOOLS.has(p.name)) return LONG_TOOL_CAP_MS
  return STUCK_MS
}

/** When the assistant last answered before the turn that ends these records began (the turn's first prompt is the last one). */
function answerBefore(recs: readonly Rec[]): number | undefined {
  let i = recs.length - 1
  while (i >= 0 && !isPrompt(recs[i] as Rec)) i--
  for (i--; i >= 0; i--) {
    const r = recs[i] as Rec
    if (r.row.type === 'assistant' && r.row.isApiErrorMessage !== true) return atOf(r.row)
  }
  return undefined
}

export function classifyStop(lines: readonly string[], input: StopInput): StopReason {
  const recs = conversation(lines, input.through)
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
  const prevAt = answerBefore(recs)
  const stuck = (how: StuckHow, key: string, when: number | undefined): StopReason => ({
    kind: 'stuck',
    how,
    uuid: key,
    at: when,
    ...(prevAt !== undefined ? { prevAt } : {}),
  })
  const { count, run } = repeatRun(recs)
  const first = run[run.length - 1]
  const firstUuid = str(first?.row.uuid)
  if (first && firstUuid && count >= (input.busy ? REPEAT_BUSY_N : REPEAT_N)) {
    const uuids = run.flatMap((r) => str(r.row.uuid) ?? [])
    return { ...stuck('repeat', firstUuid, atOf(first.row)), count, uuids } as StopReason
  }
  // a call with no result: left alone for its tool's window (the longest of them while several are out), or until the session exits
  const pending = pendingUses(recs)
  const newest = pending[0]
  if (newest) {
    const window = Math.max(...pending.map(windowOf))
    if (!Number.isFinite(window)) return { kind: 'none' } // a question or a final structured answer: never stuck, whatever the session did
    if (input.exited || input.quietMs >= window)
      return { ...stuck('tool', newest.uuid, newest.at), windowMs: window } as StopReason
    return { kind: 'none', recheckInMs: window - input.quietMs }
  }
  if (last.row.type === 'user') return noReply(recs, input, stuck)
  const stop = last.msg.stop_reason
  if (stop === null || stop === undefined || stop === 'max_tokens') {
    // the session's own chain only (a subagent's records carry a null stop_reason mid-stream), and only once the file has gone quiet
    if (last.row.isSidechain === true || typeof last.row.agentId === 'string') return { kind: 'none' }
    // a pane that still draws (busy) with a part-written reply is a hung stream, not a cut: told as a step that never went on, after STUCK_MS
    const wait = input.busy && !input.exited ? STUCK_MS : CUT_QUIET_MS
    if (input.exited || input.quietMs >= wait)
      return stuck(input.busy && !input.exited ? 'no_reply_stream' : 'cut', uuid, at)
    return { kind: 'none', recheckInMs: wait - input.quietMs }
  }
  if (ENDED.has(str(stop) ?? '') && tail?.type === 'text' && endsWithQuestion(str(tail.text) ?? ''))
    return { kind: 'question', how: 'text', uuid, at }
  return { kind: 'none' }
}

/**
 * The last record (not counting text Claude Code adds inside a turn) is the owner's side and nothing answered it: a tool result, or a
 * typed prompt. Stuck once the session has been quiet STUCK_MS, or at once when it exited.
 */
function noReply(
  recs: readonly Rec[],
  input: StopInput,
  stuck: (how: StuckHow, key: string, when: number | undefined) => StopReason,
): StopReason {
  let i = recs.length - 1
  while (i >= 0 && isAdded(recs[i] as Rec)) i--
  const r = recs[i]
  const key = str(r?.row.uuid)
  if (!r || !key || r.row.type !== 'user') return { kind: 'none' }
  // the owner's own interrupt (Claude Code writes it as the result of the step it cut short) ends the turn: nothing waits for a reply
  // a final structured-output call's result closes the turn (FINAL_TOOLS)
  const finalIds = new Set<string>()
  for (const c of recs)
    for (const b of c.blocks)
      if (b.type === 'tool_use' && FINAL_TOOLS.has(str(b.name) ?? '') && typeof b.id === 'string') finalIds.add(b.id)
  if (r.blocks.some((b) => b.type === 'tool_result' && finalIds.has(str(b.tool_use_id) ?? ''))) return { kind: 'none' }
  const interrupted = r.blocks.some((b) => b.type === 'tool_result' && NO_REPLY_TEXT.test(resultText(b.content)))
  const how: StuckHow | undefined = interrupted
    ? undefined
    : r.blocks.some((b) => b.type === 'tool_result')
      ? 'no_reply_tool'
      : isPrompt(r) && !NO_REPLY_TEXT.test(userText(r))
        ? TASK_NOTICE.test(userText(r))
          ? 'no_reply_notice'
          : 'no_reply_prompt'
        : undefined
  if (!how) return { kind: 'none' }
  if (input.exited || input.quietMs >= STUCK_MS) return stuck(how, key, atOf(r.row))
  return { kind: 'none', recheckInMs: STUCK_MS - input.quietMs }
}
