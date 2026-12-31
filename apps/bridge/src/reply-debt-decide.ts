// The turn-end rule of #2058, with no I/O so the SDK Main host, the SDK thread runner and the router's pane check all ask the same question.
// A session read owner messages and its turn ended. Was it a real end, is something still running that the end waits for, did the owner
// stop it, and has the agent already had its one more pass? Answer: nothing, wait, one more pass, or tell the owner.
import type { Debt } from './reply-debt.ts'

export type TurnEnd = {
  /** What the session still owes (open or nudged rows of ITS session). */
  owed: readonly Debt[]
  /** The result is the end of a turn: not an empty lifecycle result, not a failure (those have their own stop line). */
  real: boolean
  /** The turn raised an ask card (a question to the owner): that is an answer. */
  asked: boolean
  /** The owner pressed Stop on this turn. */
  ownerStopped: boolean
  /** The message's thread was archived since. */
  archived: (thread: string) => boolean
  /** A newer owner message is already waiting or has started the next turn, or a park or switch takes the session. */
  superseded: boolean
  /** A sub-agent or awaited background task still runs: the turn is not finished. */
  held: boolean
  /** Whether a background job that may be this message's work runs, or ended a moment ago: that message is not judged yet (#2484). */
  holds?: (d: Debt) => boolean
}

export type Decision =
  | { kind: 'none' }
  | { kind: 'wait' }
  | { kind: 'answered'; ids: string[] }
  | { kind: 'abandon'; ids: string[] }
  | { kind: 'nudge'; ids: string[] }
  | { kind: 'row'; ids: string[] }

export function decideAtTurnEnd(t: TurnEnd): Decision {
  if (t.owed.length === 0) return { kind: 'none' }
  const all = t.owed.map((d) => d.message_id)
  // the result of a turn the owner stopped is an aborted one (not a real end), and it is the one that gives the debt up
  if (t.ownerStopped) return { kind: 'abandon', ids: all }
  if (!t.real) return { kind: 'none' }
  if (t.asked) return { kind: 'answered', ids: all }
  const live = t.owed.filter((d) => !t.archived(d.thread_id))
  const gone = t.owed.filter((d) => t.archived(d.thread_id)).map((d) => d.message_id)
  if (gone.length > 0 && live.length === 0) return { kind: 'abandon', ids: gone }
  if (t.superseded) return { kind: 'none' }
  if (t.held) return { kind: 'wait' }
  const free = live.filter((d) => !t.holds?.(d))
  if (free.length === 0) return { kind: 'wait' }
  // one nudged row means the extra pass was spent: every free row gets the row now, a message read during the pass included (the
  // decision carries one kind, and a row for a message that was not nudged is better than none)
  if (free.some((d) => d.state === 'nudged')) return { kind: 'row', ids: free.map((d) => d.message_id) }
  return { kind: 'nudge', ids: free.map((d) => d.message_id) }
}

const SHOWN = 3
function named(rows: readonly Debt[], threadName: (thread: string) => string): { names: string; said: string } {
  const shown = rows.slice(-SHOWN)
  const more = rows.length > SHOWN ? ` and ${rows.length - SHOWN} earlier` : ''
  return {
    names: [...new Set(shown.map((d) => threadName(d.thread_id)))].join(', '),
    said: shown.map((d) => `"${d.preview || '(no text)'}"`).join(', ') + more,
  }
}

/** The one fixed line a session is given for its extra pass: it names the messages and says how to settle them without sending twice. */
export function nudgeLine(rows: readonly Debt[], threadName: (thread: string) => string): string {
  const { names, said } = named(rows, threadName)
  return `Talos: you read ${rows.length === 1 ? 'an owner message' : 'owner messages'} in ${names} (${said}) and this turn ended without an answer there. If it needs one, answer it now with reply. If you already answered it, or no answer is needed (a thanks, for example), call no_answer instead. Do not send the same answer twice.`
}

/** What the agent is told, once, when a message has waited for its job for STILL_AFTER_MS (reply-debt-turn.ts, tools/read-inbound.ts). The job goes on. */
export function reminderLine(rows: readonly Debt[], threadName: (thread: string) => string): string {
  const { names, said } = named(rows, threadName)
  return `Talos: the owner is still waiting for an answer to ${rows.length === 1 ? 'their message' : 'their messages'} in ${names} (${said}). Your background work goes on: do not stop it or start it again. Tell them now with reply how it stands, or call no_answer if no answer is needed.`
}

/** The one quiet line in the thread when a job has kept a message waiting for STILL_AFTER_MS (reply-debt-turn.ts). */
export const STILL_LINE = 'Still working on this; no answer yet.'

/** The row the owner sees when the extra pass also ended without an answer. */
export const unansweredRowTitle = (name: string): string => `${name} read your message but didn't answer`
