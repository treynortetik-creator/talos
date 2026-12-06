// "Behind the curtain" (specs/sdk-ab-thread.md Decision 5): the raw stream of an SDK thread's session, read-only, oldest first. A signed
// read answered on the bridge's read queue like memory.tree: the relay passes the request to the bridge and the answer back to the
// asking socket, stores nothing and replays nothing. The events are the runner's own trace file (apps/bridge/src/sdk-thread/trace.ts),
// cut as it cuts them: tool results to 4 KB, file edits as unified diffs, no thinking blocks.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { ThreadId, Ulid } from './ids.ts'

/** The bridge answers `thread.trace.request` (an SDK thread's trace view): the app shows "Behind the curtain" only then. */
export const MAIN_TRACE_FEATURE = 'main-trace/1'
export const THREAD_TRACE_FEATURE = 'thread-trace/1'
/** The most events one answer carries (the answer is also cut by its bytes). */
export const THREAD_TRACE_LIMIT_MAX = 200
/**
 * The bridge also pages backwards (`before_seq`), tells how far back the trace goes, and carries the text still streaming (`live`).
 * An older page never sends those fields (this bridge's strict request schema would refuse them), so it asks only if the bridge lists this.
 */
export const THREAD_TRACE_PAGE_FEATURE = 'thread-trace-page/1'
/** The most streaming items one answer carries. */
export const THREAD_TRACE_LIVE_MAX = 8
/** A tool result in the trace is cut at this many bytes. */
export const TRACE_RESULT_MAX_BYTES = 4096
/** The trace file rolls at this size, and its lines are kept this long. */
export const TRACE_ROLL_BYTES = 5 * 1024 * 1024
export const TRACE_RETENTION_DAYS = 7

export const ThreadTraceRequestFrame = ownerFrame('thread.trace.request', {
  request_id: Ulid,
  thread_id: ThreadId,
  /** Events with a seq above this (0: from the oldest kept). */
  after_seq: z.number().int().min(0),
  limit: z.number().int().min(1).max(THREAD_TRACE_LIMIT_MAX),
  /**
   * Pages backwards: the newest `limit` events with a seq below this, still oldest first (0: from the newest kept). Absent: the
   * request pages forward from `after_seq`, as it always did. Both set: only events past `after_seq` and below this.
   */
  before_seq: z.number().int().min(0).optional(),
  /** Also send the text that is still streaming (`live`). */
  live: z.boolean().optional(),
})

/**
 * One line of the trace. `kind`: `text` (the assistant's words), `tool_use` (name and input), `tool_result` (cut), `result` (a turn's
 * end, with usage), `error`. A kind this build does not know is kept (a newer bridge): only `seq`, `at` and `kind` are required.
 */
export const TraceEvent = z
  .object({
    seq: z.number().int().min(1),
    at: z.string().max(40),
    kind: z.string().min(1).max(40),
  })
  .catchall(z.unknown())
export type TraceEventT = z.infer<typeof TraceEvent>

export const ThreadTraceResponseFrame = frame('thread.trace.response', {
  request_id: Ulid,
  thread_id: ThreadId,
  events: z.array(TraceEvent).max(THREAD_TRACE_LIMIT_MAX),
  /** The seq to ask after for the next page: the last event's seq (the request's `after_seq` when the page is empty). */
  next_seq: z.number().int().min(0),
  /** More events are kept past `next_seq`. */
  has_more: z.boolean(),
  /** The first event's seq: ask `before_seq` this for the page before it. Absent from a bridge that does not page backwards. */
  prev_seq: z.number().int().min(0).optional(),
  /** More events are kept before the first one sent. */
  has_older: z.boolean().optional(),
  /** Text still streaming, not kept yet (an `assistant_message` with `streaming: true`), when the request asked for it. */
  live: z.array(TraceEvent).max(THREAD_TRACE_LIVE_MAX).optional(),
})
export type ThreadTraceResponseT = z.infer<typeof ThreadTraceResponseFrame>
