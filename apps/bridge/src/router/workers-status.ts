// The thread-session picture the bridge sends the app every tick (`workers.status`): one item per thread with its own session, plus any
// thread that has messages parked for the owner (so a parked message stays findable after the thread was switched off), and Main's own
// wait and wake_me timers. Pure reading: nothing here writes.
import { join } from 'node:path'
import {
  type AgentModelT,
  NEEDS_YOU_UNTYPEABLE,
  otherAgent,
  projectOf,
  standsAlone,
  supervisorFresh,
  threadSessionMode,
  WAKE_STATUS_MAX,
  type WorkerStatusItemT,
  type WorkersFileT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { fileStamp } from '../fsutil.ts'
import { sdkMainState } from '../main-wake.ts'
import { ownerHost } from '../platform.ts'
import { effectiveRuntime } from '../sdk-thread/default-runtime.ts'
import { readMainLive } from '../sdk-thread/main-ask-proof.ts'
import { MAIN_INVENTORY_FILE, readMainInventory } from '../session/sdk-main-inventory.ts'
import { mainRewindStatus } from '../session/sdk-main-rewind.ts'
import { threadLane, threadOfLane } from '../session-lane.ts'
import { stepJobsOf } from '../step-jobs/service.ts'
import { agentList, claudeModels } from '../thread-agents.ts'
import { pendingOf } from '../wake-me/service.ts'
import type { WakeMeStore } from '../wake-me/store.ts'
import type { WorkerStore } from '../worker/store.ts'
import { deafStatus } from './deaf.ts'
import type { GovernorReading } from './governor.ts'
import { ownerMessageStuck } from './owner-waiting.ts'
import { mainNeedsYou, workerStatusItem } from './status-line.ts'
import type { ThreadOffers } from './thread-offers.ts'

type Deps = { ctx: BridgeContext; store: WorkerStore; wakes: WakeMeStore; offers: ThreadOffers }

/** Claude's models as Main's session lists them; the list is read again only when its file or the model Main runs changed. */
const keptModels = new WeakMap<BridgeContext, { from: string; models: AgentModelT[] }>()
function claudeModelsNow(ctx: BridgeContext, now: number): AgentModelT[] {
  const main = sdkMainState(ctx.paths.home, now)
  const running = main?.state.model?.id
  const from = `${main?.epoch} ${running} ${fileStamp(join(ctx.paths.home, MAIN_INVENTORY_FILE))}`
  const kept = keptModels.get(ctx)
  if (kept?.from === from) return kept.models
  const models = claudeModels(readMainInventory(ctx.paths.home, main?.epoch)?.supported_models ?? [], running)
  keptModels.set(ctx, { from, models })
  return models
}

export function workersStatus(d: Deps, file: WorkersFileT | null, g: GovernorReading, now: number): WorkersStatusT {
  const { ctx } = d
  const fresh = supervisorFresh(file, now)
  const cfg = ctx.config.config
  const threads: WorkerStatusItemT[] = []
  const deaf = fresh ? deafStatus(ctx.paths.home, now) : undefined // threads Talos cannot type into (deaf.ts)
  const stuck = ownerMessageStuck(d.store, now)
  const parked = d.offers.waitingLists() // messages waiting for the owner's choice, by thread (thread-offers.ts)
  const menus = fresh && ctx.permissionModeConsent && !cfg.settings_lock && (ctx.env.mainSdk || ownerHost() === 'mac')
  const main = menus && ctx.env.mainSdk ? readMainLive(ctx.paths.home)?.mode : undefined
  for (const t of cfg.threads) {
    // a thread switched off since still lists what is parked for it, so that stays findable (and takeable)
    const dedicated = threadSessionMode(cfg, t.id) === 'dedicated'
    if (!dedicated && !parked.has(t.id)) continue
    const e = file?.threads[t.id]
    const item = workerStatusItem(t.id, effectiveRuntime(cfg, t, ctx.config.sdkDefault), e, now)
    if (
      menus &&
      e?.sdk_permission &&
      e.pane_pid > 1 &&
      e.session_id &&
      e.started_at &&
      e.runtime === 'sdk' &&
      item.runtime === 'sdk' &&
      (e.state === 'live' || e.state === 'busy') &&
      !otherAgent(t) &&
      !t.archived &&
      dedicated
    ) {
      // Match recAsks: Main can narrow Auto. Without a choice, a project on Auto works in its own folder.
      const auto =
        e.sdk_permission === 'auto'
          ? main === 'auto' || main === 'bypassPermissions'
          : e.sdk_permission === 'inherit' &&
            main === 'auto' &&
            projectOf(t)?.since !== undefined &&
            e.launched?.project !== undefined
      item.permissions = {
        mode: e.sdk_permission === 'bypass' || e.sdk_permission === 'edits' ? e.sdk_permission : auto ? 'auto' : 'ask',
        session: e.session_id,
        started: e.started_at,
      }
    }
    // a screen Talos does not type into, with no message of the owner's stuck behind it: nothing to say, on any screen or in a push
    if (item.needs_you?.kind === NEEDS_YOU_UNTYPEABLE && !stuck.has(t.id)) delete item.needs_you
    Object.assign(item, deaf?.get(t.id))
    const wl = parked.get(t.id)
    // another agent's messages, and a project's, are never Main's to take, so the thread has no such line
    if (wl && !standsAlone(t)) item.waiting = { count: wl.count, ids_hash: wl.ids_hash, oldest_at: wl.oldest_at }
    const w = pendingOf(d.wakes, threadLane(t.id))
    if (w.total > 0) Object.assign(item, { wakes: w.wakes, wakes_total: w.total })
    threads.push(item)
  }
  // main's own wakes, and those of any lane that is not a dedicated thread now (it went back to main, which runs them)
  const mainWakes = mainWakesOf(d.wakes, cfg)
  const jobs = stepJobsOf(ctx).forApp()
  // Main's own wait (a prompt at the Mac), for the app and the relay's once-per-wait push
  const mainWait = mainNeedsYou(ctx.paths.home, now)
  // What the Mac app can do, only in its own words and whatever the heartbeat's age (a closed app still has its Settings). No list is never
  // a "none": apps up to 0.1.45 have fields and list nothing, and the command-line supervisor is not the Mac app.
  const appFeatures = file?.supervisor.app_features
  const agents = agentList(ctx.paths.home, cfg.threads, () => claudeModelsNow(ctx, now))
  return {
    supported: fresh && file?.supervisor.workers_supported === true,
    supervisor_online: fresh,
    ...(fresh && file?.supervisor.sdk_only ? { sdk_only: true as const } : {}),
    threads: capThreads(threads),
    governor: g.resets_at ? { state: g.state, resets_at: g.resets_at } : { state: g.state },
    at: new Date(now).toISOString(),
    main_rewind: mainRewindStatus(ctx, now),
    rewind: true, // controls.ts rewindChat
    warm: true, // warm.ts
    ...(menus ? { permissions: true as const } : {}),
    active_threads: true, // config-file.ts threadLimit
    ...(ctx.secretCards ? { save_key: true as const } : {}), // secrets/service.ts prepareNew
    ...(ctx.folderDrop?.available ? { folder_drop: true as const } : {}), // files/folder-drop.ts
    ...(agents ? { agents } : {}),
    ...(ctx.agentSignIn ? { agent_signin: true as const } : {}), // other-agents/signin.ts
    ...(appFeatures ? { app_features: appFeatures } : {}),
    ...(mainWait ? { main_needs_you: mainWait } : {}),
    ...(jobs.length > 0 ? { jobs } : {}),
    ...(mainWakes.total > 0 ? { main_wakes: mainWakes.wakes, main_wakes_total: mainWakes.total } : {}),
  }
}

/** The picture holds at most this many threads (the frame's own limit). */
export const STATUS_THREADS_MAX = 40

/**
 * The first STATUS_THREADS_MAX threads, in order, except that a thread with messages waiting for the owner is never the one cut off: the
 * line is the only way to find them. (Only if more than STATUS_THREADS_MAX threads wait is one of those left out.)
 */
export function capThreads(items: WorkerStatusItemT[]): WorkerStatusItemT[] {
  if (items.length <= STATUS_THREADS_MAX) return items
  const keep = new Set(items.filter((i) => i.waiting).slice(0, STATUS_THREADS_MAX))
  for (const i of items) if (keep.size < STATUS_THREADS_MAX) keep.add(i)
  return items.filter((i) => keep.has(i))
}

function mainWakesOf(wakes: WakeMeStore, cfg: BridgeContext['config']['config']): ReturnType<typeof pendingOf> {
  const lanes = new Set(wakes.allOpen().map((r) => r.lane))
  const all: ReturnType<typeof pendingOf> = { wakes: [], total: 0 }
  for (const lane of lanes) {
    const thread = threadOfLane(lane)
    if (thread !== null && threadSessionMode(cfg, thread) === 'dedicated') continue
    const p = pendingOf(wakes, lane)
    all.wakes.push(...p.wakes)
    all.total += p.total
  }
  all.wakes.sort((a, b) => a.at.localeCompare(b.at))
  all.wakes = all.wakes.slice(0, WAKE_STATUS_MAX)
  return all
}
