// The client's seam for "Behind the curtain" (docs: specs/sdk-ab-thread.md, Decision 5): one signed read, `thread.trace.request`, answered by
// `thread.trace.response`. An item is whatever line the bridge keeps (an SdkTraceItem, plus `kind`); the sheet reads the few fields it shows
// and degrades an item it does not know to a plain row (features/curtain/logic.ts).

/** One kept item, as the bridge sent it. Only `seq`, `at` and `kind` are certain: the rest is read defensively. */
export type TraceRaw = { seq: number; at: string; kind: string } & Record<string, unknown>

export type TracePage = {
  /** Oldest first. */
  items: TraceRaw[]
  /** The seq to ask after for newer items (the asked `afterSeq` when the page is empty). */
  nextSeq: number
  /** Newer items are kept past `nextSeq`. */
  hasMore: boolean
  /** The first item's seq: ask `beforeSeq` this for the page before it. */
  prevSeq: number
  /** More is kept before the first item. */
  hasOlder: boolean
  /** Text still streaming, not kept yet. */
  live: TraceRaw[]
}

export type TracePageArgs = {
  threadId: string
  /** Items with a seq above this (default 0). */
  afterSeq?: number
  /** The newest `limit` items below this seq; 0: the newest of all. Absent: page forward from `afterSeq`. */
  beforeSeq?: number
  limit: number
  /** Also ask for the streaming text. */
  live?: boolean
}

export interface TraceClient {
  page(args: TracePageArgs): Promise<TracePage>
}
