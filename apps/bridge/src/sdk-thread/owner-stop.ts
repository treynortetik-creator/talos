// The owner's Stop on an SDK thread (issue 249). The hub cannot reach the runner directly (it runs in the supervisor), so it writes a
// `command` wake whose text is OWNER_STOP_TEXT; the runner's tick (wiring.ts) takes it and calls `ownerStop` here. A turn that is
// running is interrupted (bounded by the interrupt wait of group.ts); an interrupt that is not answered in time ends the session
// the way the owner's park does, so the child's group is proved gone. A session that is not in a turn is left as it is.
import type { Rec } from './rec.ts'
import { forgetCut, goesOn } from './rerun.ts'

/** The text of the command wake: this word, a space and the id of the turn the owner tapped Stop on. No leading slash, so no typed command line can equal it. */
export const OWNER_STOP_TEXT = 'owner-stop'
export const ownerStopWake = (turn: string): string => `${OWNER_STOP_TEXT} ${turn}`

/** The turn a stop wake names, or undefined when the text is not a stop wake. */
export function ownerStopTurn(text: string | undefined): string | undefined {
  return text?.startsWith(`${OWNER_STOP_TEXT} `) ? text.slice(OWNER_STOP_TEXT.length + 1) : undefined
}

/** The one line the thread gets: the words the pane thread's owner stop already uses. */
export const OWNER_STOP_LINE = 'You stopped your agent'
/** In every other thread whose message the stopped turn had read and not answered. */
export const STOPPED_ELSEWHERE_LINE = 'You stopped your agent before it answered this.'
/** What the agent reads of that line, with the owner's next message: Claude Code reports an open permission question to it as declined. */
export const OWNER_STOP_AGENT_TEXT =
  'The owner pressed Stop and ended your turn. A permission question that was open then was closed by the Stop: the owner did not say no to it. Leave that work alone and do not offer to try it again unless the owner asks.'
/** The same where another agent than Claude answers. */
export const stoppedLine = (name: string): string => `You stopped ${name}`

/** After a Stop that also ended a timer the agent had set itself (`wake_me`). */
export const WAKE_STOPPED_LINE = 'Your agent won’t wake itself later either. Your schedules stay.'
export const WAKE_STOPPED_AGENT_TEXT =
  'The owner’s Stop also ended every wake_me timer you had set. Do not set one for that work again unless the owner asks.'

/** The line for a stop that came after its turn ended. */
export const LATE_STOP_LINE = 'That stop came after the turn ended, so nothing was stopped.'

/** A Stop that only ends a wait: for the plan's limit to reset, or to go on with a turn that was cut. */
export const NOT_GOING_ON_LINE = "Stopped. Talos won't go on by itself."

export type OwnerStopResult = 'late' | 'repeat' | 'interrupted' | 'ended'

/** `words`: the one line the thread gets, in place of the owner's. `keepSteer`: a steer the stop cancels stays owed (Talos ended the turn, not the owner). */
export type OwnerStopHow = { words?: string; keepSteer?: boolean }

export type OwnerStopIo = {
  /** `p`, or a rejection once the interrupt wait has run out. */
  bound(p: Promise<unknown>): Promise<unknown>
  /** Ends the session (interrupt, close, the child's group proved gone) and leaves it parked. */
  end(rec: Rec, interrupted: boolean): Promise<void>
  /** Called once the turn is marked stopped: whatever waited on that turn (the request watch) is let go. */
  settle(rec: Rec): void
  save(rec: Rec): void
  cancelSteer(rec: Rec): void
  /**
   * Does something that arrived after `since` still wait for the session? What is older started the stopped turn or waited with it, and a
   * card tap, a timer or a hand-off among that is not retired by the Stop. Null or undefined: it cannot be told.
   */
  waits(since: number): boolean | null | undefined
  say(text: string): void
  /** The name of the agent that answers in the thread; none: the owner's own (Claude). */
  who?: string | undefined
}

/**
 * Stops `turn` (its `turn_started_at`) if it is the turn that runs now. A stop for any other turn, or one that came when nothing ran,
 * touches nothing and says so in one line; a second stop for a turn already stopped is silent and interrupts nothing. A turn that Talos
 * cut itself (a Stop tapped during an update) counts as running while the session goes on with it, or runs its message again, or is about to.
 */
export async function ownerStop(
  rec: Rec | undefined,
  turn: string,
  io: OwnerStopIo,
  how: OwnerStopHow = {},
): Promise<OwnerStopResult> {
  if (rec && turn !== '' && (rec.stoppedTurn === turn || rec.stoppedCut === turn)) return 'repeat'
  // a turn cut before its first call is not gone on with: its message is run again (rerun.ts)
  if (rec?.rerunNext && turn !== '' && rec.rerunOf === turn) {
    rec.stoppedCut = turn
    rec.rerunNext = false
    rec.owed = false
    rec.pointerTurn = true // that run would have read what waits: the settle retires what waited when the cut turn began
    io.settle(rec)
    rec.owed = io.waits(Date.parse(turn)) === true // a newer message still runs; not known: nothing runs, and it waits on
    if (!rec.owed) rec.lostWork = []
    io.save(rec)
    io.say(NOT_GOING_ON_LINE)
    return 'late'
  }
  const rerunning = !!rec && turn !== '' && rec.state === 'running' && rec.turn?.began === turn
  const began = Date.parse(turn) // of the turn the Stop names, before a re-run's own takes its place
  if (rerunning) {
    rec.stoppedCut = turn
    turn = rec.entry.turn_started_at ?? ''
  }
  const beingCut = !!rec?.cutPlanned && Date.parse(turn) === rec.lastTurnStart
  if (rec && turn !== '' && (beingCut || rec.entry.cut_turn?.turn === turn)) {
    rec.stoppedCut = turn
    const now = rec.state === 'running' && goesOn(rec) ? rec.entry.turn_started_at : null
    forgetCut(rec)
    rec.cutPlanned = null
    if (!now) {
      if (!rec.owed) rec.lostWork = [] // nothing wakes it for its old work
      io.settle(rec)
      io.save(rec)
      io.say(NOT_GOING_ON_LINE)
      return 'late'
    }
    turn = now
  }
  const q = rec?.q
  if (!rec || !q || rec.state !== 'running' || turn === '' || turn !== rec.entry.turn_started_at) {
    // the turn may have ended at the plan's limit just before the Stop got here: then it still means "don't go on"
    const waiting = !how.words && !!rec?.entry.limit_reset
    if (rec && waiting) {
      rec.entry = { ...rec.entry, limit_reset: null }
      io.save(rec)
    }
    io.say(waiting ? NOT_GOING_ON_LINE : LATE_STOP_LINE)
    return 'late'
  }
  // this turn's result is the owner's doing: it is never judged as a turn that lost its message (runner.onMessage)
  rec.stoppedTurn = turn
  io.settle(rec)
  // a message that came during the cut has no line in this re-run: it gets its own
  const newer = rerunning && io.waits(began) === true
  if (newer) rec.owed = true
  forgetCut(rec)
  rec.turn = null // a child or bridge exit before the result must not retry this stopped turn
  io.say(how.words ?? (io.who ? stoppedLine(io.who) : OWNER_STOP_LINE))
  if (rec.steer.pending !== null) {
    const queued = !rec.steer.started
    rec.owed = newer || how.keepSteer ? true : rec.steer.after
    io.cancelSteer(rec)
    if (queued) {
      await io.end(rec, false) // the SDK can still run the queued steer after interrupting the current turn
      return 'ended'
    }
  }
  io.save(rec)
  try {
    await io.bound(q.interrupt())
    return 'interrupted'
  } catch {
    if (rec.q !== q || rec.state !== 'running' || rec.entry.turn_started_at !== turn) return 'interrupted'
    await io.end(rec, true)
    return 'ended'
  }
}
