// Adapted from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit efc6af69 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
//
// A steer sent while a long foreground command runs is read by Claude only when that tool ends. T3's answer, kept here: a moment after
// the tool started, ask the CLI to move that one tool to the background (`backgroundTasks(toolUseId)`); the CLI then answers the waiting
// call with a placeholder result, Claude reads the steer at once, and the command goes on running. The CLI can take about three seconds
// to register a shell as movable, and a false reply can mean "not registered yet", so a false is asked again every second for 15 seconds.
// Differs from T3 in three places. A running subagent is not moved (see MOVABLE). A command that waits on its own approval card is not
// asked for until the card is gone. A pushed message is not proved read before its uuid is echoed, so after a move nothing new is
// scheduled for the same steer (tools already scheduled together still go), and a steer the CLI already reports as started, or that is
// held for its own turn, moves nothing.

import type { SdkMessage, SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'
import { openRootTools } from './request-watch.ts'
import { clearMoves, steerInto } from './steer.ts'

/** How long a tool runs before its move is first asked for (ms): the CLI can need about this long to register it. */
export const STEER_TOOL_GRACE_MS = 3_000
/** The wait between two asks while the answer is false (ms). */
export const STEER_MOVE_RETRY_MS = 1_000
/** How long asking goes on, counted from the first ask (ms). */
export const STEER_MOVE_WINDOW_MS = 15_000

/**
 * The tools moved to the background: commands only. T3 also moves a running subagent (Agent, Task); here that is left out, because the
 * root's result withdraws every open ask and an ask outside a turn is denied (can-use-tool.ts), so a subagent that outlived its turn
 * would lose the owner's approval cards. A command asks for nothing once it runs.
 */
export const MOVABLE = new Set(['Bash', 'PowerShell'])

type MovePort = Pick<SdkThreadPort, 'clock' | 'audit'>

/** A message arrives while the turn runs: the steer goes out as `steerInto` sends it, and the moves of the tools that run are planned. */
export function steerIn(rec: Rec, text: string, p: MovePort): boolean {
  const sent = steerInto(rec, text)
  if (sent) scheduleSteerMoves(rec, p)
  return sent
}

/** What one frame of the child changes about the planned moves. */
export function noteSteerMoves(rec: Rec, m: SdkMessage, p: MovePort): void {
  const st = rec.steer
  const root = m.parent_tool_use_id == null
  if (root && m.type === 'result') {
    clearMoves(rec, p.clock)
    return
  }
  if (
    root &&
    st.pending !== null &&
    m.type === 'command_lifecycle' &&
    (m as Record<string, unknown>).command_uuid === st.pending &&
    (m as Record<string, unknown>).state === 'started'
  ) {
    st.read = true // the CLI has taken the steer: nothing is left to move
    clearMoves(rec, p.clock)
    return
  }
  if (st.moves.size > 0) {
    const open = openRootTools(rec)
    for (const [id, h] of st.moves)
      if (!open.has(id)) {
        p.clock.clearTimeout(h)
        st.moves.delete(id)
      }
  }
  if (!root || st.pending === null) return
  const content = (m.message as { content?: unknown } | undefined)?.content
  const calls =
    m.type === 'assistant' &&
    Array.isArray(content) &&
    content.some((b) => (b as { type?: unknown } | null)?.type === 'tool_use')
  if (calls || (m.type === 'system' && m.subtype === 'task_started')) scheduleSteerMoves(rec, p)
}

/** Plans the move of each root tool that runs and could be moved, at the end of its grace (at once when it has run that long). */
function scheduleSteerMoves(rec: Rec, p: MovePort): void {
  const st = rec.steer
  const q = rec.q
  const uuid = st.pending
  if (!q?.backgroundTasks || uuid === null) return
  if (st.held || st.read || st.maintenance || st.moved.size > 0) return
  const gen = rec.gen
  for (const [id, tool] of openRootTools(rec)) {
    if (!MOVABLE.has(tool.name) || tool.background || st.moves.has(id) || st.moved.has(id)) continue
    // `needOpen`: after an answer of true the CLI may have said the placeholder result already, so the tool is then closed
    const live = (needOpen = true): boolean =>
      rec.gen === gen &&
      rec.q === q &&
      rec.state === 'running' &&
      !rec.ending &&
      rec.stoppedTurn !== rec.entry.turn_started_at &&
      rec.parkAfterTurn === null &&
      rec.steer.pending === uuid &&
      !rec.steer.held &&
      !rec.steer.read &&
      !rec.steer.maintenance &&
      (!needOpen || openRootTools(rec).has(id)) &&
      !rec.steer.moved.has(id)
    let cardOpen = false
    const attempt = (first: number | null): void => {
      if (!live()) return
      const began = first ?? p.clock.now()
      const fail = (e: unknown): void => {
        if (!live()) return
        p.audit('sdk_steer_move_failed', {
          thread: rec.id,
          tool: id,
          why: String(e instanceof Error ? e.message : e).slice(0, 120),
        })
      }
      if (rec.asks.pending().includes(id)) {
        // its approval card is open: the command has not started. Looked at again every second.
        cardOpen = true
        rec.steer.moves.set(
          id,
          p.clock.setTimeout(() => attempt(first), STEER_MOVE_RETRY_MS),
        )
        return
      }
      if (cardOpen) {
        // the card is gone: the command starts now, so it gets its whole grace again (a short approved command is never moved)
        cardOpen = false
        rec.steer.moves.set(
          id,
          p.clock.setTimeout(() => attempt(null), STEER_TOOL_GRACE_MS),
        )
        return
      }
      // another call of the same step stands open after this one and may need its output: the move would hand it a half result
      const ids = [...openRootTools(rec).keys()]
      if (ids.indexOf(id) < ids.length - 1) {
        rec.steer.moves.set(
          id,
          p.clock.setTimeout(() => attempt(null), STEER_MOVE_RETRY_MS),
        )
        return
      }
      let reply: Promise<boolean>
      try {
        reply = Promise.resolve(q.backgroundTasks?.(id) ?? false) // always with the id: none would move every subagent (Ctrl+B)
      } catch (e) {
        fail(e)
        return
      }
      reply.then((moved) => {
        if (!live(!moved)) return
        if (moved) {
          rec.steer.moved.add(id)
          p.audit('sdk_steer_moved', { thread: rec.id, tool: id })
          return
        }
        // an earlier call is still open: this one may not have started, so its window has not either
        const queued = openRootTools(rec).keys().next().value !== id
        if (!queued && p.clock.now() + STEER_MOVE_RETRY_MS - began >= STEER_MOVE_WINDOW_MS) {
          p.audit('sdk_steer_move_gave_up', { thread: rec.id, tool: id })
          return
        }
        rec.steer.moves.set(
          id,
          p.clock.setTimeout(() => attempt(queued ? null : began), STEER_MOVE_RETRY_MS),
        )
      }, fail)
    }
    st.moves.set(
      id,
      p.clock.setTimeout(() => attempt(null), Math.max(0, tool.at + STEER_TOOL_GRACE_MS - p.clock.now())),
    )
  }
}
