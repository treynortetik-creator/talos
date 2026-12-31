// Can a thread's own session take something now? Two witnesses: workers.json, as the supervisor wrote it, and the hub, which knows
// whether a session said hello (verified against the pane, the nonce and the process group, hub/server.ts). The hub is believed
// only where the file's word is the kind that goes stale: an entry the Mac set aside, and a stop nobody asked for (no reason
// recorded, a crash, an interruption). Everything else is as the file says: failed, a stale or unsupported supervisor, a stop for
// the owner, an update restart, the governor, the cap or the idle limit. Not reachable becomes a fallback to main; a cold session
// is started by the wake.
import {
  type ErrorCodeT,
  NEEDS_YOU_UNTYPEABLE,
  supervisorFresh,
  trustOn,
  type WorkerStoppedWhyT,
  type WorkersFileT,
  type WorkersReadT,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { configuredRuntime } from '../sdk-thread/default-runtime.ts'
import { folderIsBack } from '../sdk-thread/folder-gone.ts'
import { allowsStart, type GovernorReading } from './governor.ts'
import { failureReason } from './reasons.ts'
import { messageStartsAgain } from './start-why.ts'

/** A fallback to Main, with the named cause the log prints. */
export const fallbackFor = (thread: string, why: string, reason: ErrorCodeT = 'worker_unavailable'): Decision => ({
  to: 'fallback',
  thread,
  reason,
  why,
})

export type Decision =
  | { to: 'main' }
  | { to: 'fallback'; thread: string; reason: ErrorCodeT; why: string }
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

/** Main's choice of terminal has no bearing on a thread's own runtime. */
export function missingTerminal(ctx: Pick<BridgeContext, 'config'>, file: WorkersFileT | null, id: string): boolean {
  if (!file?.supervisor.sdk_only) return false
  const thread = ctx.config.thread(id)
  return !thread || configuredRuntime(ctx.config.config, thread, ctx.config.sdkDefault) !== 'sdk'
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
  /** When a message the owner wrote came in (ms): a start that failed before it is tried again for it; one that failed since is not. */
  ownerWroteAt?: number,
): Decision {
  const { ctx, file } = d
  const goneBecause = (why: string): Decision => ({ to: 'fallback', thread, reason: 'worker_unavailable', why })
  if (!file) return goneBecause('no_workers_file')
  if (!supervisorFresh(file, ctx.clock.now())) return goneBecause('supervisor_stale')
  if (!file.supervisor.workers_supported) return goneBecause('workers_off')
  if (missingTerminal(ctx, file, thread)) return goneBecause('no_tmux')
  const warm = (why: string): Decision => {
    d.notes.note(ctx, thread, why)
    return { to: 'worker', thread, cold: false }
  }
  // an entry the Mac set aside or this build cannot read: never "off", never started on a guess (protocol audit O3); a session
  // the hub hears is there whatever that entry says
  if (file.unavailable.includes(thread)) return d.hears ? warm('entry_unavailable') : goneBecause('entry_unavailable')
  const entry = file.threads[thread]
  const state = entry?.state ?? 'off'
  // (a start that only missed its folder is tried again by the next message once the folder is there: folder-gone.ts)
  const again =
    ownerWroteAt !== undefined && messageStartsAgain(entry) && ownerWroteAt > Date.parse(entry?.error?.at ?? '')
  if (state === 'failed' && entry && !again && !folderIsBack(ctx, thread, entry))
    return { to: 'fallback', thread, reason: failureReason(entry), why: 'failed' }
  // The Mac has flagged this pane as one it will not type into (the deaf-thread alarm's Needs you, after 5 minutes of refusals; issue
  // 2105): a pointer would be refused, so the work does not wait out its claim deadline: it falls back now. An owner message is parked
  // and offered, a run goes to Main. Typing works again, the flag goes, and the next arrival is routed to the session as before.
  if (entry?.needs_you?.kind === NEEDS_YOU_UNTYPEABLE) return goneBecause('deaf_thread_flagged')
  // An SDK session going to sleep (quiet, or to make room) is a cold start already: its runner starts it again for the message.
  const toSleep = entry?.runtime === 'sdk' && (entry.stopped_why === 'idle' || entry.stopped_why === 'cap')
  if (state === 'stopping' && !toSleep) {
    // The pane records a config switch as an owner stop. Its runtime and the new config identify the handover.
    if (entry?.runtime !== 'sdk') {
      const target = ctx.config.thread(thread)
      if (target && configuredRuntime(ctx.config.config, target, ctx.config.sdkDefault) === 'sdk')
        return { to: 'worker', thread, cold: true }
    }
    return d.hears && UNASKED_STOP.has(entry?.stopped_why)
      ? warm('entry_stopping_unasked')
      : goneBecause(`stopping_${entry?.stopped_why ?? 'unrecorded'}`)
  }
  // live/busy workers keep getting pointers under the governor; anything that would need a start or resume does not
  const live = state === 'live' || state === 'busy'
  if (!live && !allowsStart(d.governor(), { trust: trustOn(ctx.config.config) }))
    return { to: 'fallback', thread, reason: 'usage_governor', why: 'governor' }
  return { to: 'worker', thread, cold: !live }
}
