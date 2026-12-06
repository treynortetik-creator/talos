// The socket TraceClient: one signed `thread.trace.request`, one `thread.trace.response` routed back by `request_id`. A refusal is an
// `error{ref}` and rejects with `TalosClientError` (`mac_offline`, `internal` when no thread runs on the SDK). The paging fields go out only
// when the bridge lists `thread-trace-page/1`: an older bridge's strict request schema would refuse them.
import { newUlid, THREAD_TRACE_PAGE_FEATURE } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { TraceClient, TracePage, TraceRaw } from './traceClient.ts'

export type SocketTraceDeps = {
  /** Signs and sends `frame`, resolves with the `thread.trace.response` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
  features(): string[] | undefined
  /** What the relay lists: an older relay's strict request schema refuses the new fields, whatever the Mac lists. */
  relayFeatures(): string[] | undefined
}

const int = (v: unknown, d: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : d)

/** The items of an answer that have the three fields every item has; one that lacks them is left out, never the page. */
export function rawItems(v: unknown): TraceRaw[] {
  if (!Array.isArray(v)) return []
  return v
    .filter(
      (e): e is TraceRaw =>
        !!e && typeof e === 'object' && Number.isInteger((e as TraceRaw).seq) && typeof (e as TraceRaw).at === 'string',
    )
    .map((e) => ({ ...e, kind: typeof e.kind === 'string' ? e.kind : 'unknown' }))
}

export function createSocketTrace(d: SocketTraceDeps): TraceClient {
  return {
    async page(a) {
      if (!d.features()?.includes(THREAD_TRACE_PAGE_FEATURE) || !d.relayFeatures()?.includes(THREAD_TRACE_PAGE_FEATURE))
        throw new TalosClientError('internal', 'Update Talos on your computer and the relay to see this.')
      const afterSeq = a.afterSeq ?? 0
      const f = await d.ask({
        type: 'thread.trace.request',
        request_id: newUlid(),
        thread_id: a.threadId,
        after_seq: afterSeq,
        limit: a.limit,
        ...(a.beforeSeq !== undefined ? { before_seq: a.beforeSeq } : {}),
        ...(a.live ? { live: true } : {}),
      })
      const items = rawItems(f.events)
      const page: TracePage = {
        items,
        nextSeq: int(f.next_seq, afterSeq),
        hasMore: f.has_more === true,
        prevSeq: int(f.prev_seq, items[0]?.seq ?? 0),
        hasOlder: f.has_older === true,
        live: rawItems(f.live),
      }
      return page
    },
  }
}
