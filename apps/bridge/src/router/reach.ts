// Can a thread's own session take something now? Two witnesses: workers.json, as the supervisor wrote it, and the hub, which knows
// whether a session said hello (verified against the pane, the nonce and the process group, hub/server.ts). The hub is believed
// only where the file's word is the kind that goes stale: an entry the Mac set aside, and a stop nobody asked for (no reason
// recorded, a crash, an interruption). Everything else is as the file says: failed, a stale or unsupported supervisor, a stop for
// the owner, an update restart, the governor, the cap or the idle limit. Not reachable becomes a fallback to main; a cold session
// is started by the wake.
import {
  type ErrorCodeT,
  supervisorFresh,
  trustOn,
  type WorkerStoppedWhyT,
  type WorkersReadT,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { configuredRuntime } from '../sdk-thread/default-runtime.ts'
import { allowsStart, type GovernorReading } from './governor.ts'
import { failureReason } from './reasons.ts'

export type Decision =
  | { to: 'main' }
  | { to: 'fallback'; thread: string; reason: ErrorCodeT }
  | { to: 'worker'; thread: string; cold: boolean }

/** A stop that says nothing about the owner having asked for it (the same set rewake.ts wakes again). */
const UNASKED_STOP: ReadonlySet<WorkerStoppedWhyT | null | undefined> = new Set([
  undefined,
  null,
  'crash',
  'interrupted',
  'unknown',
])

/** `worker_route_hub_live`: said once per thread and cause. */
export class HubLiveNotes {
  private readonly said = new Set<string>()

  note(ctx: BridgeContext, thread: string, why: string) {
    const key = `${thread}:${why}`
    if (this.said.has(key)) return
    this.said.add(key)
    ctx.log.info('worker_route_hub_live', { thread, why })
  }
}

export function reachThread(
  d: {
    ctx: BridgeContext
    file: WorkersReadT | null
    /** A verified session of this thread is connected to the hub. */
    hears: boolean
    governor: () => GovernorReading
    notes: HubLiveNotes
  },
  thread: string,
): Decision {
  const { ctx, file } = d
  const gone: Decision = { to: 'fallback', thread, reason: 'worker_unavailable' }
  if (!file || !supervisorFresh(file, ctx.clock.now()) || !file.supervisor.workers_supported) return gone
  const warm = (why: string): Decision => {
    d.notes.note(ctx, thread, why)
    return { to: 'worker', thread, cold: false }
  }
  // an entry the Mac set aside or this build cannot read: never "off", never started on a guess (protocol audit O3); a session
  // the hub hears is there whatever that entry says
  if (file.unavailable.includes(thread)) return d.hears ? warm('entry_unavailable') : gone
  const entry = file.threads[thread]
  const state = entry?.state ?? 'off'
  if (state === 'failed' && entry) return { to: 'fallback', thread, reason: failureReason(entry) }
  if (state === 'stopping') {
    // The pane records a config switch as an owner stop. Its runtime and the new config identify the handover.
    if (entry?.runtime !== 'sdk') {
      const target = ctx.config.thread(thread)
      if (target && configuredRuntime(ctx.config.config, target, ctx.config.sdkDefault) === 'sdk')
        return { to: 'worker', thread, cold: true }
    }
    return d.hears && UNASKED_STOP.has(entry?.stopped_why) ? warm('entry_stopping_unasked') : gone
  }
  // live/busy workers keep getting pointers under the governor; anything that would need a start or resume does not
  const live = state === 'live' || state === 'busy'
  if (!live && !allowsStart(d.governor(), { trust: trustOn(ctx.config.config) }))
    return { to: 'fallback', thread, reason: 'usage_governor' }
  return { to: 'worker', thread, cold: !live }
}
