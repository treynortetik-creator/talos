// The bridge's checks of a signed control that goes to SDK Main (no mod): the turn's Stop, Compact, and a background task's
// Stop (`agent_stop`). Split out of session.ts, which is at its size cap. The same function runs twice: at the bridge before
// the control is handed over, and at the host after it has verified the owner's signature.
import type { ErrorCodeT } from './errors.ts'
import { argsWellFormed, checkControlFresh } from './session.ts'
import { type AgentsSnapshotT, stoppableAgentRow } from './session-agents.ts'

/**
 * SDK Main is idle, but a command the host moved to the background (#1660) still runs. The session state then says busy with this turn id
 * (`moved:` and the host's epoch, 42 of the 64 characters), so an older app shows its working line and Stop, and sends the id back as it
 * would a turn's. A newer app reads the prefix and says "Still working on it" instead of the agent's name.
 */
export const MOVED_TURN_PREFIX = 'moved:'
export const movedTurnId = (epoch: string): string => `${MOVED_TURN_PREFIX}${epoch}`
export const isMovedTurnId = (id: string | undefined): boolean => id?.startsWith(MOVED_TURN_PREFIX) === true

type Fail = { ok: false; code: ErrorCodeT; message: string }
const fail = (code: ErrorCodeT, message: string): Fail => ({ ok: false, code, message })

type MainControl = {
  action: string
  ts: string
  turn_id?: string | undefined
  args?: string | undefined
  agent_id?: string | undefined
}

export function checkSdkMainTurnControl(
  c: MainControl,
  now: number,
  busy: boolean,
  turnId: string | undefined,
  /**
   * Main is idle and its host says background tasks are live: a `stop` naming the session id (a value the schema already takes)
   * then stops them all. The app shows that Stop for the older app's missing per-row Stop. A turn Stop still names the turn.
   */
  idle?: { sessionId: string | undefined; tasks: boolean },
): { ok: true } | Fail {
  const fresh = checkControlFresh(c.ts, now)
  if (!fresh.ok) return fresh
  // a background task outlives the turn, so only the shape is checked here: the held snapshot is checkSdkMainAgentStop's
  if (c.action === 'agent_stop')
    return c.agent_id && c.args === undefined && c.turn_id === undefined
      ? { ok: true }
      : fail('args_invalid', 'Stopping an agent names one agent and takes no arguments.')
  if (c.action !== 'stop' && c.action !== 'compact') return fail('capability_missing', 'Main cannot run this control.')
  if (!argsWellFormed(c.args) || (c.action === 'stop' && c.args !== undefined))
    return fail('args_invalid', 'Stop takes no arguments. Compact accepts one line of instructions.')
  if (
    c.action === 'stop' &&
    (busy ? !turnId || c.turn_id !== turnId : !idle?.tasks || !idle.sessionId || c.turn_id !== idle.sessionId)
  )
    return fail('turn_mismatch', 'Main’s turn changed. Try again from its current session.')
  if (c.action === 'compact' && busy)
    return fail('already_running', 'Wait for Main to finish its turn before compacting.')
  return { ok: true }
}

/**
 * `agent_stop` on SDK Main: judged against the snapshot the bridge holds of Main's own tasks (live, stoppable, `can_stop`, the
 * session Main is in). A miss is `agent_not_found`; the host looks at its own rows again before it calls stopTask.
 */
export function checkSdkMainAgentStop(
  c: MainControl,
  now: number,
  sessionId: string | undefined,
  agents: AgentsSnapshotT | undefined,
): { ok: true } | Fail {
  if (c.action !== 'agent_stop') return fail('capability_missing', 'Main cannot run this control.')
  const shape = checkSdkMainTurnControl(c, now, false, undefined)
  if (!shape.ok) return shape
  if (!c.agent_id || !stoppableAgentRow(agents, sessionId, c.agent_id, true))
    return fail('agent_not_found', 'That agent already ended. Nothing was stopped.')
  return { ok: true }
}
