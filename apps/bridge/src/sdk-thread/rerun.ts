// A turn that a restart or a crash cut. One that had made no tool call (it was text only: its message was not even read) is run again ONCE.
// One that had begun to work is not run again: the session goes on from where it was, once, as Main does (supervisor/main-continuation.ts).
// Only when it is known what it did: a step that may have acted and whose result never came, work in the background, a result the saved
// conversation does not hold, a turn cut a second time or one from days ago is the owner's to decide (the router's card with "Go on",
// session-error-cards.ts). After a restart that Talos planned it goes on also when the cut step was only a build or a reply, unless
// it was cut a moment before too (its own work may be what restarts Talos); after a crash the owner is asked then. A reply is looked up before anything is said of it: sent and marked as the last, the turn was over. A message that comes first is answered, and the thread and its session hear that the old work was left.
// The crash loop guard (crashLooping) still stops a start that keeps dying, as for any other start.
import type { WorkerEntryT } from '@talos-app/protocol'
import { textMark } from '../worker/waiting.ts'
import { REPLY_TOOL } from './live-reply.ts'
import { onlyBuilds } from './only-builds.ts'
import type { SdkMessage, SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'

/** What the runner keeps of the turn that runs: whether it has called a tool, and whether it is itself a re-run. */
export type TurnRecord = {
  tools: boolean
  rerun: boolean
  /** When the turn a Stop may still name began: on a re-run the one it repeats, on a planned cut the one cut. */
  began?: string
  /** The calls that may have acted and have no result yet: id and tool. Absent with `tools`: a record of an older bridge, which kept none. */
  open?: Record<string, string>
  /** The last such call whose result came. */
  last?: string
  /** Those of its calls that were only builds or checks (only-builds.ts): the newest ones. */
  builds?: string[]
  /** The newest reply. `at`: when the call began (ms). `text`: the mark of its words, once they are whole. `to`: the thread it names. `ends`: marked as the last thing of the turn, and nothing came after it. */
  reply?: { call: string; at: number; text?: string; to?: string; ends?: true | undefined }
  /** Talos itself ended the session while this turn ran (an update, a restart, a setting): no crash. */
  planned?: true
  /** Its background work ran at the last save, or ended in it: `command`, `build` or `helper` (background-tasks.ts `workOf`). */
  work?: string
  /** At the last save a call waited for the owner: `ok_command`, `ok_step` or `question`. In the file only. */
  waits?: string
}

export const CUT_TWICE_LINE =
  "A turn was cut off by a restart twice, so it wasn't run again. Send your message again if you still need it."

/** Said when the session goes on with a cut turn: nobody wrote to the thread, and it works again. */
export const GOES_ON_LINE =
  'This thread was cut off in the middle of its work. It goes on by itself now, and looks first at what is already done.'

/** Said when a newer message comes first: the owner may not have seen the card, which is over with it. */
export const CUT_LEFT_LINE =
  'This thread was cut off in the middle of its earlier work. It answers the new message now and leaves the old work as it is. If you still want it, say so here.'
/** The same for the session, behind the line about the new message. */
export const CUT_LEFT_WORDS =
  'Your last turn was cut short, so a command or other action it started may have finished or may still be running. Nobody has asked you to go on with that work: do no step of it, and repeat none, unless the new message asks for it. Say in your answer what was left unfinished.'

/** Behind the next line to a session whose reply was cut: it has no result of it, so it can't know. */
export const REPLY_WORDS = {
  sent: 'The reply you were sending when that happened was sent: do not send it again.',
  unsent: 'The reply you were sending when that happened was not sent.',
} as const
/** With "continue" the reply can have been all that was left. */
export const REPLY_WAS_ALL = 'If nothing was left to do after that reply, end your turn now without another message.'

/** A turn older than this is not gone on with unasked, as Main's (main-continuation.ts). */
const MAX_AGE_MS = 24 * 3_600_000

/** A turn that went on and is cut again this soon may be what restarts Talos: it does not go on by itself without end. */
const LOOP_MS = 5 * 60_000

/** Calls that change nothing outside the thread's own files: one cut in the middle can be made again. */
const REPEATABLE = new Set(
  'Read Glob Grep LS WebSearch WebFetch ToolSearch TodoWrite Edit Write MultiEdit NotebookEdit'.split(' '),
)

const whyOf = (tool: string): string =>
  tool === 'Bash'
    ? 'command'
    : tool === 'Agent' || tool === 'Task'
      ? 'helper'
      : tool === REPLY_TOOL // another server's `reply` is a step like any other: Talos cannot look it up
        ? 'answer'
        : 'step'

/** Does the session still have to go on with a turn that was cut (its start is due, or that turn runs now)? */
export const goesOn = (rec: { entry: WorkerEntryT }): boolean => rec.entry.cut_turn?.goes_on === true

/** Is the owner asked about a cut turn, and has not answered? Nothing goes on by itself meanwhile. */
export const asksOwner = (rec: { entry: WorkerEntryT }): boolean => rec.entry.cut_turn?.goes_on === false

/** Nothing is left of a cut turn: it was gone on with, or the owner ended it. */
export function forgetCut(rec: { entry: WorkerEntryT }): void {
  if (rec.entry.cut_turn) rec.entry = { ...rec.entry, cut_turn: null }
}

/** The session could not come up to go on: the owner is asked instead. */
export function askInstead(rec: { entry: WorkerEntryT }): void {
  const cut = rec.entry.cut_turn
  if (cut?.goes_on) rec.entry = { ...rec.entry, cut_turn: { ...cut, goes_on: false, why: 'start' } }
}

type CutRec = Pick<Rec, 'id' | 'entry' | 'agent' | 'turn' | 'owed' | 'rerunNext' | 'rerunOf' | 'replyNote'>

/** `holds`: does the saved conversation have this call's result? `sent`: did the reply go out (worker/waiting.ts)? Null: that can't be told. */
export type CutLook = {
  holds(call: string): boolean
  sent(reply: { at: number; text: string; to?: string }): boolean | null
}

export const cutLook = (rec: Pick<Rec, 'id' | 'entry'>, p: Pick<SdkThreadPort, 'first' | 'replySent'>): CutLook => ({
  holds: (call) => p.first?.holds?.(rec.entry.cwd, rec.entry.session_id, call) ?? false,
  sent: (reply) => p.replySent?.(rec.id, reply) ?? null,
})

/** Did the reply of this call go out? */
function replySent(turn: TurnRecord, call: string, look: CutLook): boolean | null {
  const r = turn.reply
  return r?.call === call && r.text !== undefined ? look.sent({ ...r, text: r.text }) : null
}

/** Was the reply all that was left? It went out, the agent had marked it as its last, and nothing else ran. */
function wasOver(rec: CutRec, turn: TurnRecord, look: CutLook): boolean {
  const { reply, open } = turn
  if (rec.agent !== null || !reply?.ends || !open || turn.work || turn.waits) return false
  return Object.keys(open).every((id) => id === reply.call) && replySent(turn, reply.call, look) === true
}

/** Why the owner is asked about a turn that had begun to work; null: the session may go on by itself. */
function askWhy(rec: CutRec, turn: TurnRecord, nowMs: number, look: CutLook): string | null {
  const { planned, builds = [] } = turn
  if (!planned && (turn.rerun || rec.entry.cut_turn)) return 'twice'
  if (turn.rerun && nowMs - Date.parse(rec.entry.cut_turn?.at ?? '') < LOOP_MS) return 'twice'
  // another agent's calls are not followed, and an older bridge kept none
  if (rec.agent !== null || (!turn.open && turn.tools)) return 'step'
  let reply: 'sent' | 'unsent' | null = null
  for (const [id, tool] of Object.entries(turn.open ?? {})) {
    if (planned && builds.includes(id)) continue
    const sent = whyOf(tool) === 'answer' ? replySent(turn, id, look) : null
    if (sent === null) return whyOf(tool)
    reply = sent ? 'sent' : 'unsent'
  }
  // its call had a result at once: that says nothing about the work
  if (turn.work && !(planned && turn.work === 'build')) return turn.work === 'build' ? 'command' : turn.work
  if (turn.last !== undefined && !look.holds(turn.last) && !(planned && builds.includes(turn.last))) {
    const sent = replySent(turn, turn.last, look)
    if (sent === null) return 'step'
    reply ??= sent ? 'sent' : 'unsent'
  }
  if (!planned && reply) return reply
  return nowMs - Date.parse(rec.entry.last_active_at ?? '') < MAX_AGE_MS ? null : 'old'
}

/** What the session has to hear of its newest reply when the conversation has no result of it, or only the one an interrupt gave it. */
function replyNote(turn: TurnRecord, look: CutLook): CutRec['replyNote'] {
  const call = turn.reply?.call
  if (call === undefined || (!(call in (turn.open ?? {})) && look.holds(call))) return null
  const sent = replySent(turn, call, look)
  return sent === null ? null : sent ? 'sent' : 'unsent'
}

/**
 * What becomes of the turn that was running when the session was cut, on its record (used up either way). None is known of a turn from an
 * older entry: the router's own path tells the owner. `over`: nothing was left to do, so nothing is asked and nothing goes on.
 */
export function cutTurn(
  rec: CutRec,
  audit: (event: string, fields?: Record<string, string>) => void,
  say: (line: string) => void,
  nowMs: number,
  look: CutLook = { holds: () => false, sent: () => null },
): 'over' | undefined {
  const { turn } = rec
  rec.turn = null
  if (!turn) {
    if (goesOn(rec)) forgetCut(rec)
    return
  }
  if (turn.reply) rec.replyNote = replyNote(turn, look)
  if (wasOver(rec, turn, look)) {
    forgetCut(rec)
    audit('sdk_turn_was_over', { thread: rec.id })
    return 'over'
  }
  if (turn.tools || goesOn(rec)) {
    const cause = askWhy(rec, turn, nowMs, look)
    // only the words: what is asked, and what goes on by itself, is the same. Work that ran beside the wait is said first: how far it got is not known
    const work = turn.work === 'build' ? 'command' : turn.work
    const why = cause !== null && cause !== 'twice' && turn.waits ? (work ?? turn.waits) : cause
    const at = new Date(nowMs).toISOString()
    const began = rec.entry.turn_started_at ?? turn.began
    const word = why ?? (turn.planned ? PLANNED : undefined)
    rec.entry = {
      ...rec.entry,
      cut_turn: { at, goes_on: why === null, ...(word ? { why: word } : {}), ...(began ? { turn: began } : {}) },
    }
    audit(why === null ? 'sdk_turn_goes_on' : 'sdk_turn_not_rerun', {
      thread: rec.id,
      ...(word ? { why: word } : {}),
    })
  } else if (turn.rerun && !turn.planned) {
    audit('sdk_turn_not_rerun', { thread: rec.id, why: 'twice' })
    say(CUT_TWICE_LINE)
  } else {
    rec.owed = true
    rec.rerunNext = true
    rec.rerunOf = rec.entry.turn_started_at ?? undefined
    audit('sdk_turn_rerun', { thread: rec.id })
  }
}

/** The word on a turn that goes on after a planned restart: what ran in the background was only builds, so it may start them again. */
const PLANNED = 'planned'
export const goesOnPlanned = (rec: { entry: WorkerEntryT }): boolean =>
  goesOn(rec) && rec.entry.cut_turn?.why === PLANNED

function readReply(raw: unknown): TurnRecord['reply'] {
  const r = raw as { call?: unknown; at?: unknown; text?: unknown; to?: unknown; ends?: unknown } | null | undefined
  if (typeof r?.call !== 'string' || typeof r.at !== 'number' || !Number.isFinite(r.at)) return undefined
  return {
    call: r.call,
    at: r.at,
    ...(typeof r.text === 'string' ? { text: r.text } : {}),
    ...(typeof r.to === 'string' ? { to: r.to } : {}),
    ...(r.ends === true ? { ends: true } : {}),
  }
}

/** The record as the file has it (without two booleans it is no record; calls that do not read whole are none kept). */
export function readTurn(raw: unknown): TurnRecord | null {
  const t = raw as {
    tools?: unknown
    rerun?: unknown
    began?: unknown
    open?: unknown
    last?: unknown
    work?: unknown
    waits?: unknown
    builds?: unknown
    reply?: unknown
    planned?: unknown
  } | null
  if (!t || typeof t !== 'object' || typeof t.tools !== 'boolean' || typeof t.rerun !== 'boolean') return null
  const open = t.open
  const whole =
    !!open &&
    typeof open === 'object' &&
    !Array.isArray(open) &&
    Object.values(open).every((tool) => typeof tool === 'string')
  const reply = readReply(t.reply)
  return {
    tools: t.tools,
    rerun: t.rerun,
    ...(typeof t.began === 'string' ? { began: t.began } : {}),
    ...(whole ? { open: open as Record<string, string> } : {}),
    ...(typeof t.last === 'string' ? { last: t.last } : {}),
    ...(Array.isArray(t.builds) ? { builds: t.builds.filter((id) => typeof id === 'string') } : {}),
    ...(reply ? { reply } : {}),
    ...(t.planned === true ? { planned: true } : {}),
    ...(typeof t.work === 'string' ? { work: t.work.slice(0, 20) } : {}),
    ...(typeof t.waits === 'string' ? { waits: t.waits.slice(0, 20) } : {}),
  }
}

/** A tool call block: a client `tool_use` or a server-side one (`server_tool_use`, e.g. web search) already ran or is running. */
const isToolBlock = (t: unknown): boolean => t === 'tool_use' || t === 'server_tool_use'

/** Does this stream message show a tool call: a finished assistant message with a tool_use or server_tool_use block, or one that has begun to stream? */
export function showsToolUse(m: SdkMessage): boolean {
  if (m.parent_tool_use_id != null) return false
  if (m.type === 'assistant') {
    const c = (m.message as { content?: unknown } | undefined)?.content
    return Array.isArray(c) && c.some((b) => isToolBlock((b as { type?: unknown } | null)?.type))
  }
  if (m.type === 'stream_event') {
    const b = (m.event as { type?: unknown; content_block?: { type?: unknown } } | undefined)?.content_block
    return (m.event as { type?: unknown } | undefined)?.type === 'content_block_start' && isToolBlock(b?.type)
  }
  return false
}

type Block = { type?: unknown; id?: unknown; name?: unknown; input?: unknown; tool_use_id?: unknown }

/** Does a command only look (the check of the permission cards, permission/seen.ts)? */
export type Looks = (command: string) => boolean

/**
 * Notes a call that may act as it begins to stream (before it runs), and takes it out when its result comes, or when it is there in full
 * (still before it runs) and is a command that only looks.
 */
function followCalls(turn: TurnRecord, m: SdkMessage, looks: Looks, nowMs: number): TurnRecord {
  const event = m.event as { type?: unknown; content_block?: Block } | undefined
  const content = (m.message as { content?: unknown } | undefined)?.content
  const blocks: Block[] =
    m.type === 'stream_event' ? [event?.content_block ?? {}] : Array.isArray(content) ? (content as Block[]) : []
  // the next request goes out only once every call before it has its result: one a broken stream left is gone
  let open = event?.type === 'message_start' ? {} : (turn.open ?? {})
  let { last, reply, builds } = turn
  for (const b of blocks) {
    if (isToolBlock(b?.type) && reply?.ends && b.id !== reply.call) reply = { ...reply, ends: undefined } // it went on
    if (b?.type === 'tool_use' && typeof b.id === 'string' && typeof b.name === 'string') {
      const { id } = b
      const input = b.input as Record<string, unknown> | undefined
      const command = b.name === 'Bash' ? input?.command : undefined
      if (whyOf(b.name) === 'answer') {
        if (reply?.call !== id) reply = { call: id, at: nowMs }
        const to = [input?.thread_id, input?.chat_id].find((x): x is string => typeof x === 'string' && x !== '')
        if (typeof input?.text === 'string' && reply.text === undefined)
          reply = {
            ...reply,
            text: textMark(input.text),
            ...(to ? { to } : {}),
            ...(input.last === true ? { ends: true } : {}),
          }
      }
      if (typeof command === 'string' && looks(command)) {
        if (id in open) open = Object.fromEntries(Object.entries(open).filter(([x]) => x !== id))
        continue
      }
      if (typeof command === 'string' && !builds?.includes(id) && onlyBuilds(command, looks))
        builds = [...(builds ?? []), id].slice(-50)
      if (!REPEATABLE.has(b.name) && !(id in open) && id !== last) open = { ...open, [id]: b.name }
    } else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string' && b.tool_use_id in open) {
      last = b.tool_use_id
      open = Object.fromEntries(Object.entries(open).filter(([id]) => id !== last))
    }
  }
  const same =
    last === turn.last &&
    reply === turn.reply &&
    builds === turn.builds &&
    Object.keys(open).join() === Object.keys(turn.open ?? {}).join()
  if (same) return turn
  return {
    ...turn,
    open,
    ...(last === undefined ? {} : { last }),
    ...(reply ? { reply } : {}),
    ...(builds ? { builds } : {}),
  }
}

/** Record the tool use for crash recovery; true when the file must know. Only the root steered turn can settle its inbox pointer. */
export function recordToolUse(rec: Rec, m: SdkMessage, looks: Looks, nowMs: number): boolean {
  if (!rec.turn || m.parent_tool_use_id != null) return false // a helper's own frames say nothing about this turn's calls
  const turn = followCalls(rec.turn, m, looks, nowMs)
  const first = !turn.tools && showsToolUse(m)
  if (!first && turn === rec.turn) return false
  rec.turn = first ? { ...turn, tools: true, open: turn.open ?? {} } : turn
  if (first && rec.steer.started) rec.owed = rec.steer.after
  if (rec.cutPlanned) {
    // begun while the interrupt was on its way: it may act too. None is taken out, since the interrupt gives each call a result
    const { reply = rec.cutPlanned.reply, builds = rec.cutPlanned.builds, open } = rec.turn
    rec.cutPlanned = {
      ...rec.cutPlanned,
      ...(reply ? { reply } : {}),
      ...(builds ? { builds } : {}),
      open: { ...rec.cutPlanned.open, ...open },
    }
  }
  return true
}
