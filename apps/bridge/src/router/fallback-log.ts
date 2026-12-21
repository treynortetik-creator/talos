// One structured line when a thread's own session is judged unavailable and the notification goes to Main: which binding the router
// looked at (thread, runtime, entry state, session id prefix, pane pid, why it stopped, whether the hub hears a session) and the
// named cause (`why`, set at each fallback site; never guessed here). Ids and states only: never the message text, a nonce or a key.
import type { WorkersReadT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import type { Notification } from '../notify.ts'

export function logThreadFallback(
  ctx: BridgeContext,
  n: Notification,
  d: { thread: string; reason: string; why: string; waited_ms?: number },
  file: WorkersReadT | null,
  featuresOf: (thread: string) => readonly string[] | undefined,
): void {
  const e = file?.threads[d.thread]
  const hubFeatures = featuresOf(d.thread)
  ctx.log.info('thread_fallback_binding', {
    kind: n.meta.kind ?? '',
    thread: d.thread,
    reason: d.reason,
    why: d.why,
    waited_ms: d.waited_ms ?? 0,
    runtime: e?.runtime ?? 'none',
    state: e?.state ?? 'none',
    session: e?.session_id ? String(e.session_id).slice(0, 8) : 'none',
    pane_pid: e?.pane_pid ?? 0,
    stopped_why: e?.stopped_why ?? 'none',
    hub_connected: hubFeatures !== undefined,
    hub_features: hubFeatures?.join(',') ?? 'none',
    in_unavailable: file?.unavailable.includes(d.thread) ?? false,
    heartbeat_age_ms: file ? ctxAge(ctx, file) : -1,
  })
}

const ctxAge = (ctx: BridgeContext, file: WorkersReadT): number => {
  const at = Date.parse(file.supervisor.heartbeat_at)
  return Number.isFinite(at) ? ctx.clock.now() - at : -1
}

/** The late path (the thread's session never claimed the message before its deadline): the real cause of a message reaching Main. */
export function logLateFallback(
  ctx: BridgeContext,
  row: { thread_id: string; notification: Notification; woke_at: number },
  reason: string,
  file: WorkersReadT | null,
  featuresOf: (thread: string) => readonly string[] | undefined,
): void {
  const d = { thread: row.thread_id, reason, why: 'claim_deadline_passed', waited_ms: ctx.clock.now() - row.woke_at }
  logThreadFallback(ctx, row.notification, d, file, featuresOf)
}
