// The bridge keeps the exact signed phone frame. Its durable dispatch mark binds it to this
// query and turn (or idle interval). The supervisor consumes the mark once before acting.
import { Database } from 'bun:sqlite'
import { linkSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkSdkMainTurnControl,
  type ErrorCodeT,
  type Frame,
  ModControlResult,
  type ModControlResultT,
  SessionControlFrame,
  verifyOwnerFrame,
} from '@talos-app/protocol'
import { realClock } from '../clock.ts'
import type { BridgeContext } from '../context.ts'
import { DeviceStore } from '../devices.ts'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { sdkMainState } from '../main-wake.ts'
import { bounded } from '../sdk-thread/runner-util.ts'
import { readSmallFile } from '../small-file.ts'
import { applyDurableSync } from '../sqlite-sync.ts'

type Control = Extract<Frame, { type: 'session.control' }>
type Result = Pick<ModControlResultT, 'ok' | 'text' | 'code'>
const fail = (code: ErrorCodeT, text: string): Result => ({ ok: false, code, text })
const file = (home: string) => join(home, 'sdk-host-requests', '.main-control')
const mismatch = () => fail('turn_mismatch', 'Main’s turn changed. Try again from its current session.')
function check(f: Control, now: number, busy: boolean, epoch: string): Result | undefined {
  const verdict = checkSdkMainTurnControl(f, now, busy, epoch)
  if (!verdict.ok) return fail(verdict.code, verdict.message)
}

export function dispatchMainControl(ctx: BridgeContext, f: Control, raw: Record<string, unknown>): Result | undefined {
  const home = ctx.paths.home
  const now = ctx.clock.now()
  const state = sdkMainState(home, now)
  if (!state?.epoch) return fail('worker_unavailable', 'Main is unavailable.')
  const refused = check(f, now, !!state.state.busy, state.epoch)
  if (refused) return refused
  const path = file(home)
  const stage = `${path}.${f.control_id}`
  try {
    ctx.store.kvSet(`ctd:${f.control_id}`, `main:${state.epoch}`)
    writeJsonAtomic(stage, { epoch: state.epoch, frame: raw })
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
  current: () => { epoch: string; busy: boolean } | undefined,
  interrupt: () => Promise<unknown>,
  compact: (text: string) => boolean,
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
  if (f.action !== 'stop' && f.action !== 'compact') return
  const key = new DeviceStore(join(home, 'devices.json')).pinnedKey(f.device_id)
  if (!key || !(await verifyOwnerFrame(frame, key))) return
  const db = new Database(join(home, 'history.sqlite'), { readwrite: true })
  try {
    applyDurableSync(db)
    const update = db.query('UPDATE kv SET value=? WHERE key=? AND value=?')
    const id = `ctd:${f.control_id}`
    if (!update.run('running', id, `main:${epoch}`).changes) return
    // Recheck after signature verification. A result, restart or model change can arrive while it waits.
    const live = current()
    let result = live?.epoch === epoch ? check(f, now(), live.busy, epoch) : mismatch()
    if (!result) {
      try {
        if (f.action === 'stop') {
          await bounded(realClock, interrupt(), 15_000)
          result = { ok: true, text: 'Stopped.' }
        } else {
          result = compact(f.args ? `/compact ${f.args}` : '/compact')
            ? { ok: true, text: 'Compacting.' }
            : fail('worker_unavailable', 'Main could not start compacting.')
        }
      } catch {
        result = fail('worker_unavailable', 'Main did not confirm the control.')
      }
    }
    update.run(JSON.stringify({ ...result, control_id: f.control_id }), id, 'running')
  } finally {
    db.close()
  }
}
