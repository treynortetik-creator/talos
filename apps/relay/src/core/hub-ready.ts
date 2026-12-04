// The `ready` frame: what a socket is told on connecting (policy, presence, features and, for an app, the owner's state).
// Handler of the Hub class (hub.ts), which forwards to it.
import {
  ASK_TABS_FEATURE,
  BRIDGE_STANDBY_FEATURE,
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_VIEW_FEATURE,
  CARD_CODE_FEATURE,
  CONFIG_PROPOSE_FEATURE,
  CUSTOM_THEMES_FEATURE,
  FEATURES_IMPLIED_FEATURE,
  FEATURES_MAX_V1,
  GENERIC_SELECT_FEATURE,
  HEARTBEAT_FEATURE,
  MAX_FRAME_BYTES,
  NEEDS_YOU_FEATURE,
  newUlid,
  type PresenceT,
  QUIET_LINES_FEATURE,
  SCHEDULES_FEATURE,
  SCHEDULES_FEATURE_V2,
  SIGNIN_CARD_FEATURE,
  stripDeviceHidden,
  type ThreadT,
  TURN_PUSH_FEATURE,
  USAGE_SPEND_FEATURE,
  WIDE_FEATURES_FEATURE,
  withLegacyMirror,
} from '@talos-app/protocol'
import type { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import { relayFeatureList } from './features.ts'
import { type HubDeps, PING_MS } from './hub-types.ts'
import { mkFrame } from './util.ts'

/** What `ready` uses of Hub, and nothing else. Hub builds it in its constructor. */
export type ReadyCtx = {
  d: HubDeps
  readyExtras: Array<() => Record<string, unknown>>
  presence(): PresenceT
  cfg(): Parameters<typeof withLegacyMirror>[0] | typeof DEFAULT_AGENT_CONFIG
  threads(): ThreadT[]
  /** The live Mac lists this feature in its hello. */
  bridgeHas(feature: string): boolean
}

export const readyFrames = {
  /** `bridgeFeatures`: the bridge hello's list, for the bridge's own `ready` (an app's leaves it out). */
  ready(this: ReadyCtx, forApp: boolean, bridgeFeatures: readonly string[] = []): Record<string, unknown> {
    const base = mkFrame(this.d.clock, 'ready', {
      session_id: `sess_${newUlid().slice(-12)}`,
      policy: { max_frame_bytes: MAX_FRAME_BYTES, ping_ms: PING_MS },
      server_seq: this.d.store.maxSeq(),
      presence: this.presence(),
      features: [
        ...new Set([
          SCHEDULES_FEATURE,
          SCHEDULES_FEATURE_V2,
          HEARTBEAT_FEATURE,
          CONFIG_PROPOSE_FEATURE,
          CUSTOM_THEMES_FEATURE,
          NEEDS_YOU_FEATURE, // knows kind:'dialog'; the web build it ships draws it
          QUIET_LINES_FEATURE, // takes a bridge's `quiet.lines` frame and sends it to the apps that listed it
          BRIDGE_STANDBY_FEATURE, // turns a standby hello away while another bridge is connected
          WIDE_FEATURES_FEATURE, // takes a bridge hello with up to FEATURES_MAX features
          FEATURES_IMPLIED_FEATURE, // reads a bridge's features-implied/1 as its retired features
          ...relayFeatureList(),
        ]),
      ]
        .slice(0, FEATURES_MAX_V1) // an older bridge refuses a longer `ready`
        // past the cap, only to a bridge whose hello listed it: that bridge sends turn.push and reads a longer list (FEATURES_MAX)
        // SIGNIN_CARD_FEATURE goes the same way (a bridge that lists turn-push/1 reads a longer `ready`): the web build this relay
        // ships has the sign-in card's code box, so that bridge's supervisor may start a login
        .concat(!forApp && bridgeFeatures.includes(TURN_PUSH_FEATURE) ? [TURN_PUSH_FEATURE, SIGNIN_CARD_FEATURE] : [])
        // the same for a card of several questions: this relay passes its signed answers and ships a page that draws it
        .concat(!forApp && bridgeFeatures.includes(ASK_TABS_FEATURE) ? [ASK_TABS_FEATURE] : [])
        // and for the generic menu card: this relay takes the kind and ships a page that draws it
        .concat(!forApp && bridgeFeatures.includes(GENERIC_SELECT_FEATURE) ? [GENERIC_SELECT_FEATURE] : [])
        // and for the company spend meter's dollars: this relay's schema and the page it ships read them, so that bridge may send them
        .concat(!forApp && bridgeFeatures.includes(USAGE_SPEND_FEATURE) ? [USAGE_SPEND_FEATURE] : [])
        // and for the browser panel's stream (core/browser.ts): past the cap, so only to the Mac whose hello lists it, and to every
        // app (this relay routes it; whether the Mac has it is that Mac's own presence.features, which can change while the app
        // stays connected)
        .concat(forApp || bridgeFeatures.includes(BROWSER_VIEW_FEATURE) ? [BROWSER_VIEW_FEATURE] : [])
        // and for a click's `mods` (the schema is strict, so a relay from before it refuses such a click): the same way. A page sends
        // them only when this relay lists it AND its Mac does
        .concat(forApp || bridgeFeatures.includes(BROWSER_CLICK_MODS_FEATURE) ? [BROWSER_CLICK_MODS_FEATURE] : [])
        // and for a pairing code's frame (card.code, hub-bridge-frames.ts): only the Mac reads this, to know the relay carries it
        .concat(!forApp && bridgeFeatures.includes(CARD_CODE_FEATURE) ? [CARD_CODE_FEATURE] : []),
    })
    if (!forApp) return base
    const cfg = this.cfg()
    return {
      ...base,
      agent_config: withLegacyMirror(stripDeviceHidden(cfg)), // R1-1: an older app requires a top-level mirror; drop after the next release
      threads: this.threads(),
      open_cards: this.d.store.openCards(this.d.clock.now()),
      unread: this.d.store.unreadByThread(),
      read_upto: this.d.store.readByThread(),
      not_delivered: this.d.store.notDelivered(),
      statuses: this.d.store.allStatuses(),
      ...Object.assign({}, ...this.readyExtras.map((f) => f())),
    }
  },
}
