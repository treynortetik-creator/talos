// What FakeRelay's modules share: the option and record types, and the frame-type sets the relay routes by. No state.
import type { IncomingMessage } from 'node:http'
import {
  type AgentConfigT,
  BRIDGE_STANDBY_FEATURE,
  FRAME_SETS,
  READY_GATED_FEATURES,
  readyFeaturesFor,
  SECRET_CARD_FEATURE,
  sentConfigWithDefaults,
} from '@talos-app/protocol'

export type RelayDirection = 'from_app' | 'from_bridge' | 'to_app' | 'to_bridge'

export type FakeRelayOptions = {
  host?: string
  /** 'enforce' (default): hello signature, key_id and HTTP signatures are checked with `relay.bridgeKey`. */
  bridgeAuth?: 'enforce' | 'off'
  helloTimeoutMs?: number
  agentConfig?: AgentConfigT
  /** Require this header on the /ws upgrade (stands in for the session cookie): 401 without it. */
  appAuth?: { header: string; value: string }
  /** Require `Origin` to equal this on /ws: 403 otherwise. */
  origin?: string
  /** Oldest seq the relay still buffers. A catch-up from before it gets `catchup.reset{min_seq}`. */
  bufferFloor?: number
  /**
   * Like the real hub's FrameRejected: refuse a durable bridge frame with `error{ref}` and no ack (nothing is stored).
   * Return undefined to accept it.
   */
  rejectBridgeFrame?: (frame: Record<string, unknown>) => { code: string; message: string } | undefined
  /**
   * What this relay supports, sent to the bridge in `ready.features` (docs/SCHEDULES.md S1.5: the bridge mints no
   * schedule card until it lists `schedules/1`). Default `['schedules/1']`; pass `[]` to play an older relay.
   */
  relayFeatures?: string[]
  /** The build GET /healthz names (`version`). Default 'fake'. */
  relayVersion?: string
  /** `ready.features` the APP sees (what a real relay lists, e.g. 'share/1'). Default none, like a relay with the feature off. */
  appFeatures?: string[]
  /**
   * What POST /bridge/devices/:id/revoke says about the passkey. `true`/`false` play a relay that reports it; leave it out to
   * play a relay from before the field existed (the answer is then just `{ ok: true }`).
   */
  revokeSharedPasskey?: boolean
  /** The relay's clock for card expiry. Default `Date.now`; pass a test's injected clock when the Mac runs on one. */
  now?: () => number
  /** How long an unanswered `browser.open` keeps its place. Default: the real relay's limit. */
  browserAnswerMs?: number
}

/**
 * Upgrade headers that bind an app socket to a device, the way the real relay's session cookie does. They are the same
 * two headers the real relay's test sign-in understands (apps/relay/test/helpers/test-auth.ts), so one contract drives both.
 *   X-Test-Device    the session belongs to this device id: a hello or an owner frame from another device is refused.
 *   X-Test-Unpinned  the Mac has not pinned the device yet: pairing only, until `relay.pinDevice(id)` or a `device.pinned`.
 */
export const TEST_DEVICE_HEADER = 'x-test-device'
export const TEST_UNPINNED_HEADER = 'x-test-unpinned'

export type BufferEntry = { frame: Record<string, unknown>; delivered: boolean; consumed: boolean }
export type HttpRecord = {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: Buffer
  status: number
}

// Every frame set below is read off the protocol's FRAME_TABLE, the table the real relay reads: a fake must refuse what the
// real system refuses, so it keeps no list of its own.
// Kept until the bridge records it (docs/CLAUDE-CODE.md C2.5: a control until its result is recorded).
export const CONSUMABLE = FRAME_SETS.consumable
/** Frames the relay stores for the Mac and resends until it acks them. */
export const BRIDGE_DURABLE = FRAME_SETS.bridgeDurable
/** Owner frames the relay stores: a repeat of one (same id) is acked again and never passed on twice. */
export const OWNER_FRAMES = FRAME_SETS.ownerStored
/** Frames whose signing device the relay checks against the session's. */
export const DEVICE_CHECKED = FRAME_SETS.deviceChecked
/** Listed in the protocol, handled by neither the relay nor the Mac yet: taken and dropped. */
export const NOT_LIVE = FRAME_SETS.notLive
// docs/SCHEDULES.md S4: never stored or buffered, seq-less dedup, request/response by request_id, mac_offline at once.
export const SCHEDULE_OWNER = FRAME_SETS.scheduleOwner
export const V2_READ = FRAME_SETS.v2Read
export const CATCHUP_PAGE = 200

/** What an UNPINNED app socket may receive and send (core/hub.ts PAIRING_OUT / PAIRING_IN). */
export const PAIRING_OUT = FRAME_SETS.pairingOut
export const PAIRING_IN = FRAME_SETS.pairingIn

/** Bridge frames the relay stamps, acks and remembers by id (core/hub.ts processBridgeDurable). */
export const BRIDGE_STORED = FRAME_SETS.bridgeStored
/** Bridge frames that reach every pinned app. */
export const BRIDGE_TO_APPS = FRAME_SETS.bridgeToApps

export function safeJson(b: Buffer): unknown {
  try {
    return JSON.parse(b.toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * What the real hub tells a bridge in `ready.features` (readyFeaturesFor): the V1 twenty, the rest only to a bridge listing
 * ready-64/1. A gated extra (turn-push/1, card-code/1, ...) is named only when the test's list has it AND the hello lists its
 * gate, so a list without it plays an older relay.
 */
export function bridgeReadyFeatures(opts: FakeRelayOptions, bridgeHello: readonly string[]): string[] {
  return fakeReadyFeatures(
    opts.relayFeatures ?? ['schedules/1', 'schedules/2', 'thread-sessions/1', BRIDGE_STANDBY_FEATURE],
    bridgeHello,
    false,
  )
}

/** The same for an app, when the test gave it `appFeatures`: the rest only when its hello lists features-64/1. */
export function appReadyFeatures(opts: FakeRelayOptions, hello: readonly string[], full: boolean) {
  return opts.appFeatures ? { features: fakeReadyFeatures(opts.appFeatures, full ? hello : [], full) } : {}
}

/** The state a full app `ready` carries. The config is the one the bridge sent, as the real relay's is (#1945). */
export function appReadyState(config: AgentConfigT, sent: AgentConfigT | null, agents?: Record<string, unknown>) {
  const shown = sentConfigWithDefaults(sent ?? config, config)
  return {
    agent_config: shown,
    threads: shown.threads,
    open_cards: [],
    unread: {},
    statuses: [],
    ...(agents ? { session_agents: agents } : {}),
  }
}

function fakeReadyFeatures(own: readonly string[], hello: readonly string[], forApp: boolean): string[] {
  const base = own.filter((f) => !READY_GATED_FEATURES.includes(f))
  return readyFeaturesFor(base, hello, forApp).filter((f) => !READY_GATED_FEATURES.includes(f) || own.includes(f))
}

/** A page whose hello lacks secret-card/1 may not send the private card's frames (the real relay's refusal, hub-app-frames.ts). */
export const refusesSecretRead = (type: string, hello: readonly string[] | undefined): boolean =>
  (type === 'secret.give' || type === 'secret.keys') && !hello?.includes(SECRET_CARD_FEATURE)
