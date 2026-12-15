// The owner's Stop for an SDK thread (issue 249). A pane thread's stop goes to Main's mod; an SDK thread has no mod and no pane, its
// session is the runner's, in the supervisor. So the bridge checks the tap here and hands it over as a `command` wake whose text is
// OWNER_STOP_TEXT (sdk-thread/owner-stop.ts), which the runner turns into an interrupt of the turn that is running. Only the owner's
// signed `session.control` comes here (inbound.ts checks the signature first); the main session's `thread_session` tool has no stop.
// A thread that is not in a turn is a no-op that succeeds: nothing is written, so a stop can never land on the NEXT turn.
import { checkControlFresh, supervisorFresh } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { say } from '../owner-words.ts'
import { ownerStopWake } from '../sdk-thread/owner-stop.ts'
import { WorkersReader, writeControl } from '../worker/files.ts'

export const SDK_STOP_WORDS = {
  idle: 'Nothing was running, so nothing was stopped.',
  asked: 'Stopping.',
  gone: 'That turn already ended. Nothing was stopped.',
  get down() {
    return say({
      mac: 'The Talos app on your Mac isn’t running, so nothing was stopped.',
      linux: 'Talos on your computer isn’t running, so nothing was stopped.',
    })
  },
  noArgs: 'Stopping takes no arguments.',
  notWritten: "Couldn't pass the stop on. Try again.",
}

export type SdkStopOutcome = {
  result: {
    ok: boolean
    code?: 'control_stale' | 'args_invalid' | 'internal' | 'turn_mismatch' | 'worker_unavailable'
    text: string
  }
  /** The runner was asked to interrupt a turn: the bridge notes that the owner ended it. */
  asked: boolean
}

export function sdkStop(
  ctx: Pick<BridgeContext, 'clock' | 'paths' | 'log'>,
  f: {
    thread_id: string
    ts: string
    turn_id?: string | undefined
    args?: string | undefined
    agent_id?: string | undefined
  },
  workers: WorkersReader = new WorkersReader(ctx.paths.home),
): SdkStopOutcome {
  const fresh = checkControlFresh(f.ts, ctx.clock.now())
  if (!fresh.ok) return { result: { ok: false, code: 'control_stale', text: fresh.message }, asked: false }
  if (f.args !== undefined || f.agent_id !== undefined)
    return { result: { ok: false, code: 'args_invalid', text: SDK_STOP_WORDS.noArgs }, asked: false }
  // `busy` in the runner's file is a turn in progress; its `turn_started_at` is the turn id the app was told
  const file = workers.read()
  const entry = file?.threads[f.thread_id]
  // a snapshot that cannot be read for this thread is not "idle": say so rather than claim nothing was running
  if (file?.unavailable.includes(f.thread_id))
    return { result: { ok: false, code: 'worker_unavailable', text: SDK_STOP_WORDS.down }, asked: false }
  if (entry?.state !== 'busy') return { result: { ok: true, text: SDK_STOP_WORDS.idle }, asked: false }
  if (!supervisorFresh(file, ctx.clock.now()) || !file?.supervisor.workers_supported)
    return { result: { ok: false, code: 'worker_unavailable', text: SDK_STOP_WORDS.down }, asked: false }
  // the pane's rule: the tap names the turn it was made on, and only that turn is stopped
  if (!f.turn_id || f.turn_id !== entry.turn_started_at)
    return { result: { ok: false, code: 'turn_mismatch', text: SDK_STOP_WORDS.gone }, asked: false }
  try {
    writeControl(
      ctx.paths.home,
      {
        v: 1,
        thread_id: f.thread_id,
        message_ids: [],
        at: new Date(ctx.clock.now()).toISOString(),
        reason: 'control',
        action: 'command',
        text: ownerStopWake(f.turn_id),
        by: 'owner',
      },
      (msg, fields) => ctx.log.warn(msg, fields),
    )
  } catch (e) {
    ctx.log.warn('sdk stop not written', { error: (e as Error).message })
    return { result: { ok: false, code: 'internal', text: SDK_STOP_WORDS.notWritten }, asked: false }
  }
  return { result: { ok: true, text: SDK_STOP_WORDS.asked }, asked: true }
}
