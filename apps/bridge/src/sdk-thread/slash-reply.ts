// The CLI's own answer to a typed slash command. Claude answers most built-ins (/model, /config, /usage ...) as plain text with no
// turn: a `result` with `num_turns: 0` and the words in `result`. That answer used to reach only the transcript (#1531), so the owner
// saw "Sent /x". The host arms a catch before it types the line and feeds every message of the session to `offer`; the first result
// after the line is the answer when it ran no turn. Each catch belongs to its own typed line: lines are answered in order, so a catch that
// gave up (timed out, or the line ran a turn) stays queued until its own result passes, and that result is never another line's answer. A real turn (a skill, /compact) is not an answer: it posts itself as before.
import type { SdkMessage } from './port.ts'

/** How long a typed command waits for its answer. Shorter than the bridge's wait for Main's host (MAIN_COMMAND_WAIT_MS), so the answer still fits. */
export const SLASH_REPLY_MS = 12_000

export type SlashReplyWait = {
  /** The answer's words, or undefined when none came in time or the line ran a turn. `ms` shortens the wait (never lengthens it). */
  text(ms?: number): Promise<string | undefined>
  /** Gives the catch up (the line could not be typed). */
  cancel(): void
}
export type SlashReplyPort = { arm(within: <T>(p: Promise<T>, ms?: number) => Promise<T>): SlashReplyWait }

/** waiting: the owner's answer is awaited. late: it timed out. turn: the line ran a real turn. The last two only wait for their own result to pass. */
type Catch = {
  texts: string[]
  done: (text: string | undefined) => void
  phase: 'waiting' | 'late' | 'turn'
  at: number
  /** The query the line was typed into: a catch from a query that has since ended (a restart) can get no result. */
  of: unknown
}

/** A catch whose result never came is dropped after this long, so one lost result cannot shift every later answer. */
const CATCH_LIFE_MS = 10 * 60_000

/** The words of an assistant message's text blocks. */
function assistantText(m: SdkMessage): string {
  const content = (m.message as { content?: unknown } | undefined)?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .flatMap((b: { type?: unknown; text?: unknown }) =>
      b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [],
    )
    .join('\n')
}

/** The typed lines of one session (a thread's runner record, or Main's host) that await their results, oldest first. */
export class SlashReply implements SlashReplyPort {
  private queue: Catch[] = []
  /** `of` names the session's live query; a catch armed under an earlier one is dropped, so a result lost with a dead child cannot
   *  shift every later answer onto the line before it. */
  constructor(
    public ms: number = SLASH_REPLY_MS,
    public of: () => unknown = () => undefined,
  ) {}

  /** Lets go of the catches whose query has ended: their results died with it. */
  private dropEnded(): void {
    const live = this.of()
    for (const c of this.queue) if (c.of !== live) c.done(undefined)
    this.queue = this.queue.filter((c) => c.of === live)
  }

  arm(within: <T>(p: Promise<T>, ms?: number) => Promise<T>): SlashReplyWait {
    let done: Catch['done'] = () => {}
    const p = new Promise<string | undefined>((r) => {
      done = r
    })
    const now = Date.now()
    this.dropEnded()
    this.queue = this.queue.filter((c) => c.phase === 'waiting' || now - c.at < CATCH_LIFE_MS)
    const mine: Catch = { texts: [], done, phase: 'waiting', at: now, of: this.of() }
    this.queue.push(mine)
    return {
      text: (ms) =>
        within(p, Math.min(this.ms, ms ?? this.ms))
          .catch(() => undefined)
          .finally(() => {
            if (mine.phase === 'waiting') mine.phase = 'late' // still queued: its own result will pass and be dropped
          }),
      cancel: () => {
        this.queue = this.queue.filter((c) => c !== mine)
        done(undefined)
      },
    }
  }

  /** Every message of the session passes here, in order. Returns true when the message was the answer (it is then not posted again). */
  offer(m: SdkMessage): boolean {
    this.dropEnded()
    const c = this.queue[0]
    if (!c || m.parent_tool_use_id != null) return false
    if (m.type === 'stream_event') {
      // the model is streaming: a real turn, which posts itself; no need to wait out the clock for an answer that will not come
      if (c.phase === 'waiting') {
        c.phase = 'turn'
        c.done(undefined)
      }
      return false
    }
    if (m.type === 'assistant') {
      const t = assistantText(m).trim()
      if (t && c.phase === 'waiting') c.texts.push(t)
      return false
    }
    if (m.type !== 'result') return false
    const r = m as SdkMessage & { origin?: { kind?: string }; num_turns?: unknown; result?: unknown }
    if (r.origin?.kind === 'task-notification') return false // a background task's result is not this line's
    this.queue.shift() // this result is the oldest line's own, whoever still waits for it
    if (c.phase !== 'waiting') return false
    const own = typeof r.result === 'string' ? r.result.trim() : ''
    const said = r.num_turns === 0 ? own || c.texts.join('\n') : ''
    c.done(said || undefined)
    return said !== ''
  }
}
