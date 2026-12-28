// The bridge keeps the exact signed phone frame. Its durable dispatch mark binds it to this
// query and turn (or idle interval). The supervisor consumes the mark once before acting.
import { Database } from 'bun:sqlite'
import { linkSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkSdkMainTurnControl,
  type ErrorCodeT,
  type Frame,
  isMovedTurnId,
  ModControlResult,
  type ModControlResultT,
  movedTurnId,
  SessionControlFrame,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { realClock } from '../clock.ts'
import type { BridgeContext } from '../context.ts'
import { DeviceStore } from '../devices.ts'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { noServer } from '../local-lines.ts'
import { sdkMainState } from '../main-wake.ts'
import { NOT_GOING_ON_LINE } from '../sdk-thread/owner-stop.ts'
import { bounded } from '../sdk-thread/runner-util.ts'
import { readSmallFile } from '../small-file.ts'
import { applyDurableSync } from '../sqlite-sync.ts'
import { dropMainReset } from '../wake-me/limit-reset.ts'

type Control = Extract<Frame, { type: 'session.control' }>
type Result = Pick<ModControlResultT, 'ok' | 'text' | 'code'>
const fail = (code: ErrorCodeT, text: string): Result => ({ ok: false, code, text })
const file = (home: string) => join(home, 'sdk-host-requests', '.main-control')
/** The turn Stop's answer while background tasks stay live: the next Stop (Main is idle then) stops them all. */
export const STOPPED_WITH_TASKS = 'Background tasks still running · tap Stop again to stop them'
const plural = (n: number) => `${n} background task${n === 1 ? '' : 's'}`
/** An idle Stop's answers (not a turn that was stopped, so no stop notice goes with them). */
export const isTaskStopAnswer = (text: string) =>
  /^(Stopped \d+ background task|Couldn.t stop \d+|No background tasks|Stopped\. Talos won|That command already ended)/.test(
    text,
  )
const mismatch = () => fail('turn_mismatch', 'Main’s turn changed. Try again from its current session.')
function check(
  f: Control,
  now: number,
  busy: boolean,
  epoch: string,
  session?: string,
  tasks = false,
): Result | undefined {
  const verdict = checkSdkMainTurnControl(f, now, busy, epoch, { sessionId: session, tasks })
  if (!verdict.ok) return fail(verdict.code, verdict.message)
}

export function dispatchMainControl(ctx: BridgeContext, f: Control, raw: Record<string, unknown>): Result | undefined {
  const home = ctx.paths.home
  const now = ctx.clock.now()
  const state = sdkMainState(home, now)
  if (!state?.epoch) return fail('worker_unavailable', 'Main is unavailable.')
  // a turn Stop names the turn; while only a command we moved runs, the state's turn id is `moved:<epoch>` (protocol session-sdk-main.ts)
  const refused = check(
    f,
    now,
    !!state.state.busy,
    state.state.turn_id ?? state.epoch,
    state.state.session_id,
    state.tasks,
  )
  if (refused) return refused
  return dispatchMainRequest(ctx, file(home), f.control_id, `main:${state.epoch}`, { epoch: state.epoch, frame: raw })
}

export function dispatchMainRequest(
  ctx: BridgeContext,
  path: string,
  id: string,
  mark: string,
  request: object,
): Result | undefined {
  const stage = `${path}.${id}`
  try {
    ctx.store.kvSet(`ctd:${id}`, mark)
    writeJsonAtomic(stage, request)
    linkSync(stage, path)
  } catch {
    return fail('worker_unavailable', 'Main could not take this control. Try again.')
  } finally {
    removeFile(stage)
  }
}

export function mainControlResult(value: string | undefined) {
  if (!value?.startsWith('{')) return
  try {
    return ModControlResult.safeParse(JSON.parse(value)).data
  } catch {
    return
  }
}

export async function takeMainControl(
  home: string,
  now: () => number,
  current: () => { epoch: string; busy: boolean; session?: string; tasks?: boolean; moved?: number } | undefined,
  interrupt: () => Promise<unknown>,
  compact: (text: string) => boolean,
  /** Stops one background task by id: false when the host holds no live task by that id; throws when it cannot. */
  stopTask: (taskId: string) => Promise<boolean> = async () => false,
  limitMs = 15_000,
  /** A background task is still running (a turn Stop spares it): the Stop answer says where to stop it. */
  backgroundState: () => { live: boolean; unlisted: boolean } = () => ({ live: false, unlisted: false }),
  /** An idle Stop: stops every live task the host holds, however many the sheet lists. Counts what was and was not stopped. */
  stopAll: () => Promise<{ stopped: number; failed: number }> = async () => ({ stopped: 0, failed: 0 }),
  /** A Stop for `moved:<epoch>`: stops the commands the host moved to the background and nothing else. */
  stopMoved: () => Promise<{ stopped: number; failed: number }> = async () => ({ stopped: 0, failed: 0 }),
) {
  const path = file(home)
  const data = readSmallFile(path, 16 * 1024)
  if (data.kind === 'absent') return
  removeFile(path)
  if (data.kind !== 'data') return
  const { frame, epoch } = JSON.parse(data.text)
  const parsed = SessionControlFrame.safeParse(frame)
  if (!parsed.success || typeof epoch !== 'string') return
  const f = parsed.data
  if (f.action !== 'stop' && f.action !== 'compact' && f.action !== 'agent_stop') return
  const pinned = (name: string) => new DeviceStore(join(home, name)).pinnedKey(f.device_id)
  // the Stop of the chat window on a Mac without a relay is signed by the Mac app's own key (local-chat.ts): a Stop, and nothing else
  const local = f.action === 'stop' && noServer({ ...process.env, TALOS_APP_HOME: home })
  const key = pinned('devices.json') ?? (local ? pinned(join('run', 'chat-device.json')) : undefined)
  if (!key || !(await verifyOwnerFrame(frame, key))) return
  const db = new Database(join(home, 'history.sqlite'), { readwrite: true })
  try {
    applyDurableSync(db)
    const update = db.query('UPDATE kv SET value=? WHERE key=? AND value=?')
    const id = `ctd:${f.control_id}`
    if (!update.run('running', id, `main:${epoch}`).changes) return
    // Recheck after signature verification. A result, restart or model change can arrive while it waits.
    const live = current()
    // Idle Main, and the Stop names the moved-command turn of THIS epoch: it stops those commands, or says they already ended. Another
    // epoch (a turn began or the child restarted since) is the mismatch below; a real turn is stopped by its own id as ever.
    const moving = f.action === 'stop' && isMovedTurnId(f.turn_id) && live?.epoch === epoch && !live.busy
    let result =
      live?.epoch === epoch
        ? check(f, now(), live.busy || moving, moving ? movedTurnId(epoch) : epoch, live.session, live.tasks === true)
        : mismatch()
    if (!result) {
      try {
        if (moving) {
          const n = live?.moved ?? 0
          const { stopped, failed } = n > 0 ? await bounded(realClock, stopMoved(), limitMs) : { stopped: 0, failed: 0 }
          result =
            failed > 0
              ? fail(
                  'worker_unavailable',
                  `${stopped > 0 ? `Stopped ${plural(stopped)}. ` : ''}Couldn't stop ${failed}.`,
                )
              : {
                  ok: true,
                  text:
                    stopped > 0 ? `Stopped ${plural(stopped)}.` : 'That command already ended. Nothing was stopped.',
                }
        } else if (f.action === 'stop' && live?.busy) {
          await bounded(realClock, interrupt(), 15_000)
          result = { ok: true, text: backgroundState().live ? STOPPED_WITH_TASKS : 'Stopped.' }
        } else if (f.action === 'stop') {
          // idle, with background tasks live (the check above allowed it): stop them all
          const { stopped, failed } = await bounded(realClock, stopAll(), limitMs)
          const said =
            failed > 0 ? `${stopped > 0 ? `Stopped ${plural(stopped)}. ` : ''}Couldn't stop ${failed}.` : undefined
          result = said
            ? fail('worker_unavailable', said)
            : { ok: true, text: stopped > 0 ? `Stopped ${plural(stopped)}.` : 'No background tasks were running.' }
        } else if (f.action === 'agent_stop') {
          // the row ends when the SDK's task_notification (stopped) arrives, not here
          result = (await bounded(realClock, stopTask(f.agent_id ?? ''), limitMs))
            ? { ok: true, text: 'Stopping.' }
            : fail('agent_not_found', 'That agent already ended. Nothing was stopped.')
        } else {
          result = compact(f.args ? `/compact ${f.args}` : '/compact')
            ? { ok: true, text: 'Compacting.' }
            : fail('worker_unavailable', 'Main could not start compacting.')
        }
      } catch {
        result = fail('worker_unavailable', 'Main did not confirm the control.')
      }
    }
    // a Stop that found no turn (it may just have ended at the plan's limit) still means "don't go on"
    if (f.action === 'stop' && !live?.busy && dropMainReset(home) && !result.ok)
      result = { ok: true, text: NOT_GOING_ON_LINE }
    update.run(JSON.stringify({ ...result, control_id: f.control_id }), id, 'running')
  } finally {
    db.close()
  }
}
