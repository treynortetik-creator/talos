// The bridge's side of "Behind the curtain": answers the signed `thread.trace.request` from the runner's trace files. The runner may
// live in another process (the supervise command); the files are the only thing they share. Only a thread the SDK runner hosts has a
// trace to read: any other thread id gets an empty page, never a file read.
import { existsSync } from 'node:fs'
import { THREAD_TRACE_LIVE_MAX } from '@talos-app/protocol'
import { mainSessionHome } from '../main-wake.ts'
import type { ThreadTraceService } from '../v2-seams.ts'
import { sdkThreadIds } from './store.ts'
import { cutBytes, readLive, type TraceOptions, TraceStore, tracePath } from './trace.ts'

/** What one answer's items and live text may add up to (the frame limit is 256 KB; the rest is the envelope and headroom). */
export const PAGE_BUDGET_BYTES = 200_000
/** The streaming text's share of it. */
export const LIVE_BUDGET_BYTES = 64 * 1024

// A worker can also have the id "main". Keep the supervisor's stream in its own directory.
export const mainTraceStore = (o: TraceOptions) => new TraceStore({ ...o, home: mainSessionHome(o.home) })
export function threadTraceService(home: string, now: () => number = Date.now, mainSdk = false): ThreadTraceService {
  const store = new TraceStore({ home, now })
  const main = mainTraceStore({ home, now })
  const hasMain = () => mainSdk || existsSync(tracePath(mainSessionHome(home), 'main'))
  return {
    // offered while some thread is on the SDK (read now: the owner may flip one on or off at any time)
    get mainAvailable() {
      return hasMain()
    },
    get available() {
      return hasMain() || sdkThreadIds(home).length > 0
    },
    page(f) {
      const isMain = f.thread_id === 'main' && hasMain()
      const source = isMain ? main : store
      if (!isMain && !sdkThreadIds(home).includes(f.thread_id))
        return { thread_id: f.thread_id, events: [], next_seq: f.after_seq, has_more: false }
      const asked = f.before_seq !== undefined || f.live === true
      // the streaming text counts against the same budget as the page, so the two together stay under the frame limit
      const live = f.live ? liveItems(source, isMain ? mainSessionHome(home) : home, f.thread_id, now()) : undefined
      const liveBytes = live ? Buffer.byteLength(JSON.stringify(live)) : 0
      const p = source.page(f.thread_id, f.after_seq, f.limit, Math.max(0, PAGE_BUDGET_BYTES - liveBytes), f.before_seq)
      // an older app never sends the new fields, so it never gets them back; a newer one gets all three
      if (!asked) return { thread_id: f.thread_id, events: p.events, next_seq: p.next_seq, has_more: p.has_more }
      return {
        thread_id: f.thread_id,
        events: p.events,
        next_seq: p.next_seq,
        has_more: p.has_more,
        prev_seq: p.prev_seq ?? 0,
        has_older: p.has_older ?? false,
        ...(live ? { live } : {}),
      }
    },
  }
}

/** The text the runner is streaming now, as unkept items past the newest kept seq (the runner is another process: its live file). */
function liveItems(store: TraceStore, home: string, thread: string, nowMs: number) {
  const found = readLive(home, thread, nowMs).slice(0, THREAD_TRACE_LIVE_MAX)
  if (found.length === 0) return []
  const each = Math.floor(LIVE_BUDGET_BYTES / found.length)
  const texts = found.map((t) => cutBytes(t, each).text)
  const all = store.read(thread)
  const seq = (all[all.length - 1]?.seq ?? 0) + 1
  const at = new Date(nowMs).toISOString()
  return texts.map((text) => ({
    seq,
    at,
    kind: 'assistant_message',
    type: 'assistant_message',
    status: 'running',
    streaming: true,
    text,
  }))
}
