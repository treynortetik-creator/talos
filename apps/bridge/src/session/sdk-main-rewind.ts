import type { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  type AgentConfigT,
  checkControlFresh,
  type FrameOf,
  leadThreadFor,
  type WorkersStatusT,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { sdkMainState } from '../main-wake.ts'
import { dispatchMainRequest, mainControlResult } from './sdk-main-control.ts'

export const rewindFile = (home: string) => join(home, 'sdk-host-requests', '.main-rewind')
export const changed = 'The chat changed. Close this and try again.'
export const working = 'The agent is still working. Let it finish or stop it, then try again.'
export const rewindMark = (epoch: string, at: number) => `rewind:${epoch}:${at}`

/** Read the last numbered message even in chats the phone has never opened. */
export function rewindPreview(db: Database, cfg: AgentConfigT, epoch: string): WorkersStatusT['main_rewind'] {
  const latest = db.query<{ seq: number | null }, [string]>('SELECT MAX(seq) AS seq FROM messages WHERE thread_id=?')
  const thread_id = cfg.default_thread
  const through = latest.get(thread_id)?.seq
  if (!through || through < 0 || leadThreadFor(cfg, thread_id)) return
  const shared = cfg.threads.flatMap((t) => {
    if (t.archived || t.id === thread_id || leadThreadFor(cfg, t.id)) return []
    const seq = latest.get(t.id)?.seq
    return seq && seq > 0 ? [{ thread_id: t.id, name: t.name, through: seq }] : []
  })
  return { epoch, thread_id, through, shared }
}

export function mainRewindStatus(ctx: BridgeContext, now: number) {
  if (!ctx.env?.mainSdk) return
  const live = sdkMainState(ctx.paths.home, now)
  if (live?.rewind && live.epoch) return rewindPreview(ctx.store.db, ctx.config.config, live.epoch)
}

export function dispatchMainRewind(
  ctx: BridgeContext,
  f: FrameOf<'thread.session.control'>,
  raw: Record<string, unknown>,
) {
  const at = ctx.clock.now()
  const preview = mainRewindStatus(ctx, at)
  const tap = f.main_rewind
  if (!tap || !preview || !checkControlFresh(f.ts, at).ok || !isDeepStrictEqual(tap, { ...preview, after: tap.after }))
    return changed
  const s = ctx.schedules
  if (
    s &&
    (s.wakeRuns.size ||
      Object.values(s.sidecar.all.inflight).some((r) => !r.closed) ||
      s.lastGood?.schedules.some((j) => j.today === 'running'))
  )
    return 'A scheduled job is running. Try again when it finishes.'
  const refused = dispatchMainRequest(ctx, rewindFile(ctx.paths.home), f.control_id, rewindMark(tap.epoch, at), {
    at,
    frame: raw,
  })
  if (refused) return 'The computer could not start the rewind. Try again.'
}

export function mainRewindResult(ctx: BridgeContext, id: string) {
  const r = mainControlResult(ctx.store.kvGet(`ctd:${id}`))
  return r?.control_id === id ? { id, ok: r.ok, text: r.text } : undefined
}
