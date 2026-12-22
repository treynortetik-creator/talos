// A turn that a restart or a crash cut. The rule (the owner's answer, specs/sdk-ab-thread.md Decision 4): it is run again ONCE, and only
// when it had made no tool call before the cut (it was text only: its message was not even read, so nothing it did can be done twice).
// A turn that had called a tool is not run again: the thread is told so in plain words. A re-run that is cut again is not run a second
// time. The crash loop guard (crashLooping) still stops a start that keeps dying, as for any other start.
import type { SdkMessage } from './port.ts'
import type { Rec } from './rec.ts'

/** What the runner keeps of the pointer turn that runs: whether it has called a tool, and whether it is itself a re-run. */
export type TurnRecord = { tools: boolean; rerun: boolean }

export const CUT_TOOLS_LINE =
  "A turn was cut off by a restart after it had started using tools, so it wasn't run again. Send your message again if you still need it."
export const CUT_TWICE_LINE =
  "A turn was cut off by a restart twice, so it wasn't run again. Send your message again if you still need it."

export type CutVerdict =
  | { kind: 'none' } // nothing is known of the turn (an older entry, or a turn Claude began by itself): the router's own path tells the owner
  | { kind: 'rerun' }
  | { kind: 'notice'; why: 'tools' | 'twice'; line: string }

/** What to do with the turn that was running when the session was cut. */
export function judgeCut(turn: TurnRecord | null | undefined): CutVerdict {
  if (!turn) return { kind: 'none' }
  if (turn.tools) return { kind: 'notice', why: 'tools', line: CUT_TOOLS_LINE }
  if (turn.rerun) return { kind: 'notice', why: 'twice', line: CUT_TWICE_LINE }
  return { kind: 'rerun' }
}

/**
 * Carries the verdict out on a session's record: a re-run owes the pointer again and marks the next one as a re-run (one audit line); a
 * notice goes to the thread (one audit line). The turn's record is used up either way.
 */
export function cutTurn(
  rec: { id: string; turn: TurnRecord | null; owed: boolean; rerunNext: boolean },
  audit: (event: string, fields?: Record<string, string>) => void,
  say: (line: string) => void,
): void {
  const v = judgeCut(rec.turn)
  rec.turn = null
  if (v.kind === 'rerun') {
    rec.owed = true
    rec.rerunNext = true
    audit('sdk_turn_rerun', { thread: rec.id })
  } else if (v.kind === 'notice') {
    audit('sdk_turn_not_rerun', { thread: rec.id, why: v.why })
    say(v.line)
  }
}

/** The record as the file has it (anything that is not exactly two booleans is no record). */
export function readTurn(raw: unknown): TurnRecord | null {
  const t = raw as { tools?: unknown; rerun?: unknown } | null
  return t && typeof t === 'object' && typeof t.tools === 'boolean' && typeof t.rerun === 'boolean'
    ? { tools: t.tools, rerun: t.rerun }
    : null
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

/** Record the first tool use for crash recovery. Only the root steered turn can settle its inbox pointer. */
export function recordToolUse(rec: Rec, m: SdkMessage): boolean {
  if (!rec.turn || rec.turn.tools || !showsToolUse(m)) return false
  rec.turn = { ...rec.turn, tools: true }
  if (rec.steer.started) rec.owed = rec.steer.after
  return true
}
