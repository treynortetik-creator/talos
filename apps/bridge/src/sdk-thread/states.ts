// The states of one SDK thread session and the only way to change them. A move is one SDK_TRANSITIONS allows; any other is a bug
// here: it is audited as `sdk_bug` and refused, never thrown into the bridge. (The pane engine's table, WORKER_TRANSITIONS, is for
// panes; an SDK session has no pane, so it has its own, smaller one.) The file's words for the same states are in FILE_STATE.
import type { WorkerStateT } from '@talos-app/protocol'

export const SDK_STATES = ['off', 'starting', 'running', 'idle', 'parked', 'stopping', 'failed'] as const
export type SdkState = (typeof SDK_STATES)[number]

/**
 * off -> starting (a start); starting -> running (a message went in), idle (up, nothing owed), failed, stopping, parked (the child
 * died while starting is a failed start, so not here); running (in a turn) -> idle (the turn ended), stopping (an asked end),
 * parked (the child died: a crash parks a live session at once), failed (crash loop); idle -> running, stopping, parked (child
 * died), failed; stopping -> parked, off, failed; parked -> starting, off; failed -> starting, off, parked.
 */
export const SDK_TRANSITIONS: Readonly<Record<SdkState, readonly SdkState[]>> = {
  off: ['starting'],
  starting: ['running', 'idle', 'failed', 'stopping'],
  running: ['idle', 'stopping', 'parked', 'failed'],
  idle: ['running', 'stopping', 'parked', 'failed'],
  stopping: ['parked', 'off', 'failed'],
  parked: ['starting', 'off'],
  failed: ['starting', 'off', 'parked'],
}

/** The states in which the session's child runs: each holds a slot under max_live. */
export const SDK_SLOT_STATES: readonly SdkState[] = ['starting', 'running', 'idle', 'stopping']

/** workers.json's word for each state (WorkerState): a session in a turn is `busy`, one waiting is `live`. */
export const FILE_STATE: Readonly<Record<SdkState, WorkerStateT>> = {
  off: 'off',
  starting: 'starting',
  running: 'busy',
  idle: 'live',
  parked: 'parked',
  stopping: 'stopping',
  failed: 'failed',
}

/** A state read back from workers.json, as this module has it. `parking` is `stopping`: the child is gone either way. */
export const stateFromFile = (s: WorkerStateT): SdkState =>
  s === 'live'
    ? 'idle'
    : s === 'busy'
      ? 'running'
      : s === 'parking'
        ? 'stopping'
        : (s as Exclude<WorkerStateT, 'live' | 'busy' | 'parking'>)

export const legalSdkMove = (from: SdkState, to: SdkState): boolean => SDK_TRANSITIONS[from].includes(to)

/** Moves a session to `to` when that is legal (or it is there already); false, with an `sdk_bug` audit, when it is not. */
export function moveTo(
  w: { id: string; state: SdkState },
  to: SdkState,
  audit: (event: string, fields?: Record<string, string>) => void,
): boolean {
  if (w.state === to) return true
  if (!legalSdkMove(w.state, to)) {
    audit('sdk_bug', { thread: w.id, from: w.state, to })
    return false
  }
  w.state = to
  return true
}
