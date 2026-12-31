// The `ready` frame: what a socket is told on connecting (policy, presence, features and, for an app, the owner's state).
// Handler of the Hub class (hub.ts), which forwards to it.
import {
  type AgentConfigT,
  BRIDGE_STANDBY_FEATURE,
  CONFIG_PROPOSE_FEATURE,
  CUSTOM_THEMES_FEATURE,
  FEATURES_IMPLIED_2_FEATURE,
  FEATURES_IMPLIED_3_FEATURE,
  FEATURES_IMPLIED_FEATURE,
  HEARTBEAT_FEATURE,
  MAX_FRAME_BYTES,
  MAX_THREADS,
  MESSAGE_FILES_FEATURE,
  NEEDS_YOU_FEATURE,
  newUlid,
  PAGE_LINKS_FEATURE,
  PAGE_PASSWORD_FEATURE,
  type PresenceT,
  QUIET_LINES_FEATURE,
  REPLY_PARTIAL_FEATURE,
  REPLY_PIECES_FEATURE,
  RESTART_SCHEDULER_FEATURE,
  readyFeaturesFor,
  SCHEDULES_FEATURE,
  SCHEDULES_FEATURE_V2,
  SECRET_CARD_FEATURE,
  SECRET_NEW_FEATURE,
  stripDeviceHidden,
  TAKE_OVER_FEATURE,
  type ThreadT,
  WAITING_FEATURE,
  WIDE_FEATURES_FEATURE,
  withLegacyMirror,
} from '@talos-app/protocol'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import { relayFeatureList } from './features.ts'
import { type HubDeps, LEGACY_PING_MS } from './hub-types.ts'
import { threadUse } from './thread-use.ts'
import { mkFrame } from './util.ts'

/** What `ready` uses of Hub, and nothing else. Hub builds it in its constructor. */
export type ReadyCtx = {
  d: HubDeps
  readyExtras: Array<() => Record<string, unknown>>
  presence(): PresenceT
  /** The synced config as the Mac sent it (Hub.deviceConfig), or null before the first sync. */
  deviceConfig(): AgentConfigT | null
  threads(): ThreadT[]
}

/** For a window that reconnects after the list grew. Only the display copy is shortened, never the stored config. */
export function shortThreadList(frame: Record<string, unknown>): Record<string, unknown> {
  const key = frame.type === 'ready' ? 'agent_config' : 'config'
  const config = frame[key] as AgentConfigT | undefined
  if (!config || config.threads.length <= MAX_THREADS) return frame
  const active = config.threads.filter((t) => !t.archived)
  const threads = [...active, ...config.threads.filter((t) => t.archived)].slice(0, MAX_THREADS)
  return { ...frame, [key]: { ...config, threads }, ...(key === 'agent_config' ? { threads } : {}) }
}

/** An app's hello features, as `ready` reads them: only whether it lists features-64/1. */
export const appReader = (a: { wideFeatures: boolean }): string[] => (a.wideFeatures ? [WIDE_FEATURES_FEATURE] : [])

/** Default flags before the wire cap and before adding features negotiated for a connection. */
export function uncappedReadyFeatures(): string[] {
  return [
    ...new Set([
      SCHEDULES_FEATURE,
      SCHEDULES_FEATURE_V2,
      HEARTBEAT_FEATURE,
      RESTART_SCHEDULER_FEATURE,
      TAKE_OVER_FEATURE,
      CONFIG_PROPOSE_FEATURE,
      CUSTOM_THEMES_FEATURE,
      NEEDS_YOU_FEATURE, // knows kind:'dialog'; the web build it ships draws it
      REPLY_PARTIAL_FEATURE, // takes a bridge's `reply.partial` frame and sends it to the visible apps that listed it
      REPLY_PIECES_FEATURE, // also one that holds only what was added, and tells the bridge which conversations are open
      SECRET_CARD_FEATURE, // passes an owner's sealed `secret.give` to the Mac and its answer back, and keeps nothing of either
      SECRET_NEW_FEATURE, // passes `secret.keys` op `new`: an older relay refuses the whole frame
      QUIET_LINES_FEATURE, // takes a bridge's `quiet.lines` frame and sends it to the apps that listed it
      BRIDGE_STANDBY_FEATURE, // turns a standby hello away while another bridge is connected
      WIDE_FEATURES_FEATURE, // takes a bridge hello with up to FEATURES_MAX features
      FEATURES_IMPLIED_FEATURE, // reads a bridge's features-implied/1 as its retired features
      FEATURES_IMPLIED_2_FEATURE, // and features-implied/2 as the later ones: room in a bridge's full list
      FEATURES_IMPLIED_3_FEATURE,
      MESSAGE_FILES_FEATURE,
      WAITING_FEATURE, // keeps the receipt `waiting` of a message whose device is not paired yet
      ...relayFeatureList(),
    ]),
  ]
}

export const readyFrames = {
  /** `readerFeatures`: the hello's own list: the bridge's for its `ready`, an app's `features-64/1` for an app's. */
  ready(
    this: ReadyCtx,
    forApp: boolean,
    readerFeatures: readonly string[] = [],
    pingMs: number = LEGACY_PING_MS, // the bridge's ready, and any caller that names none: the slow rate
  ): Record<string, unknown> {
    const features = uncappedReadyFeatures()
    if (forApp && this.d.env.PUBLIC_PAGE_LINKS) features.push(PAGE_PASSWORD_FEATURE, PAGE_LINKS_FEATURE)
    const base = mkFrame(this.d.clock, 'ready', {
      session_id: `sess_${newUlid().slice(-12)}`,
      policy: { max_frame_bytes: MAX_FRAME_BYTES, ping_ms: pingMs },
      server_seq: this.d.store.maxSeq(),
      presence: forApp ? this.presence() : { ...this.presence(), new_mac: undefined }, // a new Mac's request is no business of the Mac
      // what this reader may read (readyFeaturesFor): the V1 twenty first, in their frozen order, then what only a reader that listed
      // its marker (a bridge's ready-64/1, an app's features-64/1) or a gate takes
      features: readyFeaturesFor(features, readerFeatures, forApp),
    })
    if (!forApp) {
      const wentBack = this.d.store.wentBack.latest()
      return wentBack ? { ...base, went_back: wentBack } : base
    }
    const cfg = this.deviceConfig()
    const waiting = this.d.store.waitingForPair()
    return {
      ...base,
      agent_config: withLegacyMirror(stripDeviceHidden(cfg ?? DEFAULT_AGENT_CONFIG)), // R1-1: an older app requires a top-level mirror; drop after the next release
      threads: cfg?.threads ?? this.threads(), // the web app shows this list: a thread's newer fields too
      open_cards: this.d.store.openCards(this.d.clock.now()),
      unread: this.d.store.unreadByThread(),
      read_upto: this.d.store.readByThread(),
      not_delivered: this.d.store.notDelivered(),
      ...(waiting.length ? { waiting } : {}),
      statuses: this.d.store.allStatuses(),
      thread_use: threadUse(this.d.store.db),
      ...Object.assign({}, ...this.readyExtras.map((f) => f())),
    }
  },
}
