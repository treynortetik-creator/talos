// The bridge's side of the deaf-thread alarm (packages/protocol/src/deaf-thread.ts): it reads which threads the supervisor says cannot be
// typed into (deaf-threads.json) for `workers.status` and `talos-app doctor`. A bad file is no information, never a throw.
import { join } from 'node:path'
import {
  DEAF_FILE_MAX_BYTES,
  DEAF_FILE_MAX_FUTURE_MS,
  DEAF_FILE_STALE_MS,
  DEAF_THREADS_FILE,
  DeafThreadsFile,
  deafMinutes,
} from '@talos-app/protocol'
import { type BridgeContext, threadRef } from '../context.ts'
import type { Notification } from '../notify.ts'
import { readRegularFile } from '../safe-open.ts'

export type DeafThread = { thread: string; since: number; minutes: number; refusals_1h: number }

/**
 * The threads the supervisor says cannot be typed into now. Only while the file is fresh (a stopped app writes nothing, and an old
 * wait must not read as now); any doubt is none.
 */
export function readDeafThreads(home: string, nowMs: number): DeafThread[] {
  const buf = readRegularFile(join(home, DEAF_THREADS_FILE), DEAF_FILE_MAX_BYTES)
  if (!buf) return []
  try {
    const p = DeafThreadsFile.safeParse(JSON.parse(buf.toString('utf8')))
    if (!p.success) return []
    if (p.data.at - nowMs > DEAF_FILE_MAX_FUTURE_MS || nowMs - p.data.at > DEAF_FILE_STALE_MS) return []
    return Object.entries(p.data.threads).map(([thread, v]) => ({
      thread,
      since: v.since,
      minutes: deafMinutes(v.since, nowMs),
      refusals_1h: v.refusals_1h,
    }))
  } catch {
    return []
  }
}

/** `workers.status` items' `deaf` field by thread, for the threads the supervisor lists (only while its file is fresh). */
export function deafStatus(
  home: string,
  nowMs: number,
): Map<string, { deaf: { minutes: number; refusals_1h: number } }> {
  return new Map(
    readDeafThreads(home, nowMs).map((d) => [d.thread, { deaf: { minutes: d.minutes, refusals_1h: d.refusals_1h } }]),
  )
}

/** Main ran a scheduled run that belonged to `thread`: the run history says so ("ran in Main, not in <thread>"). Never fails the hand-over, which is done. */
export function markRanInMain(ctx: BridgeContext, n: Notification, thread: string): void {
  if (n.meta.kind !== 'schedule_run') return
  try {
    ctx.schedules?.markRanInMain(n.meta.run_id, n.meta.schedule_id, n.meta.ds, thread, threadRef(ctx, thread).name)
  } catch (e) {
    ctx.log.warn('run not marked as ran in Main', { thread, error: (e as Error).message })
  }
}
