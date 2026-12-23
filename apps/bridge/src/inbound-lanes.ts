// Which session's lane an inbound frame belongs to. An owner message waits for its undo point before it is delivered
// (undo/service.ts), up to 5 s; it does that on its session's lane, off the serial inbound queue, so other sessions go
// on. Everything that acts on the same session must keep its place behind such a message: a stop sent after a message
// must stop that message's turn, not run first and let the message start a fresh one.
//
// - message: always on its session's lane.
// - session and thread-session controls, card answers: on their session's lane while it has
//   work queued, inline on the serial queue as before when it has none (a card answer with files, which are fetched
//   first, is always on it). A session control
//   acts on main's session, so it also waits on main's lane.
// - frames that can touch any session (a config patch or a settings card's answer, a notification action whose thread
//   is only known after its check, an agent restart): wait until every lane is idle, then run inline. That holds the
//   serial queue while a lane finishes: up to the 5 s undo hold plus the delivery. A notification Reply, once checked,
//   goes on its session's lane like any message (inbound-cards.ts).
// A message can also give its lane up for a while: it waits, up to 2 minutes, behind an earlier message of its thread whose
// hand-over failed (inbound-reask.ts). A frame the owner acts with (`ownerActs`) does not overtake such a message: on its lanes,
// the waiting ones are handed over first and then it runs (Inbound.releaseHeld).
//
// - anything else (an integration event, a digest, a share, a problem report: frames for main's session): behind every
//   lane that has work queued (a thread's message may yet fall back to main; up to the 5 s hold), inline as before when
//   none has. A replay is told in the order it was sent.
import { leadThreadFor, UndoCardPayload } from '@talos-app/protocol'
import type { BridgeContext } from './context.ts'
import type { Item, Of } from './inbound-shared.ts'
import { sessionsInFolder } from './undo/busy.ts'

/** The main session's lane: every thread without a lead of its own. Not a thread id (those start with a letter). */
export const MAIN_LANE = '#main'

/** `anyBusy`: also wait on every lane that is busy when the frame arrives (its message may still go to main). */
export type LanePlan = { keys: string[]; always: boolean; anyBusy?: true } | 'barrier' | undefined

/** The lane of the session that answers `thread`: its lead's, or main's. */
export function sessionLane(ctx: BridgeContext, thread: string): string {
  return leadThreadFor(ctx.config.config, thread) ?? MAIN_LANE
}

export function lanePlan(ctx: BridgeContext, it: Item): LanePlan {
  const f = it.frame
  switch (f.type) {
    case 'message':
      return { keys: [sessionLane(ctx, f.thread_id)], always: true }
    case 'session.control': {
      // the app's session controls act on main's session whatever thread they were typed in
      const keys = [...new Set([MAIN_LANE, sessionLane(ctx, f.thread_id)])]
      return { keys, always: false }
    }
    case 'thread.session.control':
      return { keys: [sessionLane(ctx, f.thread_id)], always: f.action === 'rewind' }
    case 'undo.request':
      // reads the thread's folder to make the card: behind that session's queued turn, never ahead of it, and always on
      // the lane, so the git calls of a large folder never hold up the other threads' messages
      return { keys: [sessionLane(ctx, (f as Of<'undo.request'>).thread_id)], always: true }
    case 'card.resolve': {
      const row = ctx.ledger.get((f as Of<'card.resolve'>).card_id)
      // a settings card can change which session answers a thread: like a config patch, it waits for every lane
      if (row?.binding.kind === 'config') return 'barrier'
      // an undo card rewrites a folder: always on the lanes of every session that can write in it (main's when it is
      // main's folder, each thread worker's whose folder overlaps it), so their next messages wait for the restore
      if (row?.binding.kind === 'undo') {
        const p = UndoCardPayload.safeParse(row.binding.payload)
        const keys = new Set([sessionLane(ctx, row.thread_id)])
        if (p.success) {
          const s = sessionsInFolder(ctx, p.data.root, row.thread_id)
          if (s.main) keys.add(MAIN_LANE)
          for (const l of s.leads) keys.add(l)
        }
        return { keys: [...keys], always: true }
      }
      // an answer with files fetches them first (permission/question-files.ts): always on the lane, as a message with files is, so a
      // slow download never holds up the other sessions
      const files = (f as Of<'card.resolve'>).attachments !== undefined
      return row ? { keys: [sessionLane(ctx, row.thread_id)], always: files } : undefined
    }
    case 'config.patch':
    case 'native.act':
    case 'agent.recover':
      return 'barrier'
    default:
      // everything else that reaches a session reaches main's (an integration event, a digest, a share, a problem
      // report): it keeps its place behind every message still waiting, since a thread worker's message can still be
      // handed to main, and runs inline as before when none is
      return { keys: [MAIN_LANE], always: false, anyBusy: true }
  }
}

/**
 * An owner's act that a message sent before it must not come after: a control, a card's answer, an undo, a settings change, a Run.
 * Not a plain message (another thread's does not end a wait) and nothing that comes in by itself (an event, a digest). A notification
 * tap is only known to be an Approve or a Reply once it is checked, so its handler releases for itself (inbound-cards.ts).
 */
export function ownerActs(it: Item): boolean {
  const f = it.frame
  switch (f.type) {
    case 'message':
      return f.intent === 'run' || f.run_where !== undefined
    case 'session.control':
    case 'thread.session.control':
    case 'agent.recover':
    case 'card.resolve':
    case 'undo.request':
    case 'plugin.add.request':
    case 'config.patch':
      return true
    default:
      return false
  }
}

/** A backlog answers every thread it carries in main's session, so it waits for each of their lanes. */
export function backlogLanes(ctx: BridgeContext, items: Item[]): string[] {
  const keys = new Set([MAIN_LANE])
  for (const it of items) keys.add(sessionLane(ctx, (it.frame as Of<'message'>).thread_id))
  return [...keys]
}
