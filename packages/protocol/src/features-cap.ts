// Which features a bridge lists in its hello, given what the relay it talks to said in its last `ready`.
//   - At most FEATURES_MAX_V1 (20) unless that relay listed WIDE_FEATURES_FEATURE: an older relay refuses a longer hello.
//   - Only features the relay alone reads can share a marker, and only if the relay listed it in `ready`.
//     Apps read presence.features by name, including older phone builds.
import { NATIVE_ACT_DEVICE_FEATURE } from './act-device.ts'
import { ATTEST_FEATURE } from './bridge-attest.ts'
import { ACCOUNT_SWITCH_FEATURE, ASK_TABS_FEATURE, GENERIC_SELECT_FEATURE } from './dialog-card.ts'
import { BROWSER_CLICK_MODS_FEATURE, BROWSER_POINT_FEATURE, BROWSER_VIEW_FEATURE } from './frames-browser.ts'
import { CARD_CODE_FEATURE } from './frames-cards.ts'
import { THREAD_TRACE_PAGE_FEATURE } from './frames-thread-trace.ts'
import { MCP_SERVERS_FEATURE } from './mcp-servers.ts'
import {
  FEATURES_MAX,
  FEATURES_MAX_V1,
  MESSAGE_FILES_FEATURE,
  READY_WIDE_FEATURE,
  WIDE_FEATURES_FEATURE,
} from './models.ts'
import { PEER_FEATURE } from './peer.ts'
import { CARD_OPENS_FEATURE } from './permission-opens.ts'
import { PLUGIN_ADD_TARGET_FEATURE } from './plugin-add.ts'
import { PROBLEMS_FEATURE, PROBLEMS_INSTALL_FEATURE, PROBLEMS_OWN_ATTACHED_FEATURE } from './problems.ts'
import { NATIVE_ACT_FEATURE } from './push-rich.ts'
import {
  SESSION_INVENTORY_SAME_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  SESSION_TURN_THREAD_FEATURE,
  USAGE_SPEND_FEATURE,
} from './session.ts'
import { SIGNIN_CARD_FEATURE } from './signin-rules.ts'
import { SESSION_SUPPORTED_MODELS_FEATURE } from './supported-models.ts'
import { THEMES_V2_FEATURE, THEMES_V3_FEATURE } from './theme.ts'
import { TURN_PUSH_FEATURE } from './turn-push.ts'
import { WIDGETS_FEATURE } from './widgets.ts'

/** In `ready.features`: this relay reads a bridge hello's FEATURES_IMPLIED_FEATURE as all of IMPLIED_BRIDGE_FEATURES. */
export const FEATURES_IMPLIED_FEATURE = 'features-implied/1'
/** Bridge features only the relay reads, which a bridge leaves out for FEATURES_IMPLIED_FEATURE. */
export const IMPLIED_BRIDGE_FEATURES: readonly string[] = [NATIVE_ACT_FEATURE, PROBLEMS_FEATURE]
/**
 * In `ready.features`: this relay reads a bridge hello's FEATURES_IMPLIED_2_FEATURE as all of IMPLIED_2_BRIDGE_FEATURES. A bridge
 * hears it only when its hello lists READY_WIDE_FEATURE.
 */
export const FEATURES_IMPLIED_2_FEATURE = 'features-implied/2'
/**
 * More bridge features only the relay reads (no app ever did). Frozen once released, and only features EVERY bridge that knows the
 * marker has: the marker claims them all.
 */
export const IMPLIED_2_BRIDGE_FEATURES: readonly string[] = [
  TURN_PUSH_FEATURE,
  ASK_TABS_FEATURE,
  GENERIC_SELECT_FEATURE,
  ACCOUNT_SWITCH_FEATURE,
  USAGE_SPEND_FEATURE,
  SESSION_TURN_THREAD_FEATURE,
  NATIVE_ACT_DEVICE_FEATURE,
  ATTEST_FEATURE,
]

/** Replaces both earlier markers when the bridge also has the optional report and peer services. */
export const FEATURES_IMPLIED_3_FEATURE = 'features-implied/3'
const IMPLIED_3_BRIDGE_FEATURES: readonly string[] = [
  ...IMPLIED_BRIDGE_FEATURES,
  ...IMPLIED_2_BRIDGE_FEATURES,
  PROBLEMS_INSTALL_FEATURE,
  PROBLEMS_OWN_ATTACHED_FEATURE,
  PEER_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  CARD_CODE_FEATURE,
  MCP_SERVERS_FEATURE,
]

/**
 * What makes room, in this order, when a relay without FEATURES_IMPLIED_2_FEATURE would get too long a list: larger messages, the one nothing reads yet
 * (a plugin for one thread only), the themes such a relay's own app does not know, and then its offer of iris and harbor.
 */
const SPARE_BRIDGE_FEATURES: readonly string[] = [
  MESSAGE_FILES_FEATURE,
  PLUGIN_ADD_TARGET_FEATURE,
  THEMES_V3_FEATURE,
  THEMES_V2_FEATURE,
]

/**
 * `all` is everything this bridge implements, most important first (what an older relay or app sees is the first 20).
 * `relay` is the last `ready.features` from this relay, or null before the first one: then the list is the one any relay
 * takes. READY_WIDE_FEATURE is never cut from a wide list: without it the relay keeps back all it has past the V1 twenty.
 */
export function helloFeatures(all: readonly string[], relay: readonly string[] | null): string[] {
  // Only a relay that routes point requests needs a slot for them in the hello.
  let list = all.filter((f) => f !== BROWSER_POINT_FEATURE || relay?.includes(f))
  if (relay?.includes(FEATURES_IMPLIED_3_FEATURE) && IMPLIED_3_BRIDGE_FEATURES.every((f) => list.includes(f))) {
    list = [FEATURES_IMPLIED_3_FEATURE, ...list.filter((f) => !IMPLIED_3_BRIDGE_FEATURES.includes(f))]
  } else {
    if (relay?.includes(FEATURES_IMPLIED_FEATURE))
      list = [FEATURES_IMPLIED_FEATURE, ...list.filter((f) => !IMPLIED_BRIDGE_FEATURES.includes(f))]
    if (relay?.includes(FEATURES_IMPLIED_2_FEATURE))
      list = [...list.filter((f) => !IMPLIED_2_BRIDGE_FEATURES.includes(f)), FEATURES_IMPLIED_2_FEATURE]
  }
  if (!relay?.includes(WIDE_FEATURES_FEATURE)) return list.slice(0, FEATURES_MAX_V1)
  for (const spare of SPARE_BRIDGE_FEATURES) if (list.length > FEATURES_MAX) list = list.filter((f) => f !== spare)
  if (list.length > FEATURES_MAX && list.includes(READY_WIDE_FEATURE))
    list = [...list.filter((f) => f !== READY_WIDE_FEATURE).slice(0, FEATURES_MAX - 1), READY_WIDE_FEATURE]
  return list.slice(0, FEATURES_MAX)
}

/**
 * The twenty features every relay told a bridge before ready-64/1, by name, in the order it told them. Frozen: an older bridge
 * (or app) refuses a `ready` longer than 20, so it still gets exactly these (the ones this relay has), however many more the
 * relay registers and in whatever order. A new relay feature is never added here.
 */
export const RELAY_FEATURES_V1: readonly string[] = [
  'schedules/1',
  'schedules/2',
  'heartbeat/1',
  'config-propose/1',
  'custom-themes/1',
  'needs-you/1',
  'quiet-lines/1',
  'bridge-standby/1',
  'features-64/1',
  'features-implied/1',
  'health/1',
  'problems/1',
  'share/1',
  'term-view/1',
  'term-type/1',
  'term-shell/1',
  'agents/1',
  'thread-sessions/1',
  'usage-as-of/1',
  'undo/1',
]

/**
 * Past the V1 twenty, the relay names a feature only to a bridge whose hello lists its gate (that bridge reads a longer `ready`),
 * and `forApp` ones to every app (this relay routes it; the Mac's own `presence.features` says whether the Mac has it).
 */
const READY_GATED: ReadonlyArray<{ gate: string; features: readonly string[]; forApp?: true }> = [
  { gate: TURN_PUSH_FEATURE, features: [TURN_PUSH_FEATURE, SIGNIN_CARD_FEATURE] },
  { gate: ASK_TABS_FEATURE, features: [ASK_TABS_FEATURE] },
  { gate: GENERIC_SELECT_FEATURE, features: [GENERIC_SELECT_FEATURE] },
  { gate: ACCOUNT_SWITCH_FEATURE, features: [ACCOUNT_SWITCH_FEATURE] },
  { gate: USAGE_SPEND_FEATURE, features: [USAGE_SPEND_FEATURE] },
  { gate: SESSION_TURN_THREAD_FEATURE, features: [SESSION_TURN_THREAD_FEATURE] },
  // the supported models travel in the same lists, what a yes opens in a card's payload, and the owner's lists in frames of their own, so they need no gate of their own (a bridge's
  // hello is at its FEATURES_MAX)
  {
    gate: SESSION_THREAD_COMMANDS_FEATURE,
    features: [
      SESSION_THREAD_COMMANDS_FEATURE,
      SESSION_INVENTORY_SAME_FEATURE,
      SESSION_SUPPORTED_MODELS_FEATURE,
      CARD_OPENS_FEATURE,
      WIDGETS_FEATURE,
    ],
  },
  { gate: BROWSER_VIEW_FEATURE, features: [BROWSER_VIEW_FEATURE, BROWSER_POINT_FEATURE], forApp: true },
  { gate: BROWSER_CLICK_MODS_FEATURE, features: [BROWSER_CLICK_MODS_FEATURE], forApp: true },
  { gate: CARD_CODE_FEATURE, features: [CARD_CODE_FEATURE] },
  // the paged trace read (`before_seq`, `live`): this relay's strict request schema takes them
  { gate: THREAD_TRACE_PAGE_FEATURE, features: [THREAD_TRACE_PAGE_FEATURE], forApp: true },
]

/** Every name READY_GATED can add: not part of the relay's own list, so a fake that plays an older relay leaves them out. */
export const READY_GATED_FEATURES: readonly string[] = READY_GATED.flatMap((g) => g.features)

/**
 * `ready.features` for one reader. `relay` is every feature this relay has. `reader` is the reader's hello features: a bridge's
 * (read for READY_WIDE_FEATURE and the gates) or, with `forApp`, an app's (read for WIDE_FEATURES_FEATURE).
 * The V1 twenty the relay has come first, in RELAY_FEATURES_V1 order. The rest of `relay` follows only for a reader that reads
 * a longer list, then the gated extras; at most FEATURES_MAX.
 */
export function readyFeaturesFor(relay: readonly string[], reader: readonly string[], forApp: boolean): string[] {
  const first = RELAY_FEATURES_V1.filter((f) => relay.includes(f))
  const wide = reader.includes(forApp ? WIDE_FEATURES_FEATURE : READY_WIDE_FEATURE)
  const rest = wide ? relay.filter((f) => !RELAY_FEATURES_V1.includes(f)) : []
  const extras = READY_GATED.filter((g) => (forApp ? g.forApp === true : bridgeHasFeature(reader, g.gate))).flatMap(
    (g) => g.features,
  )
  return [...new Set([...first, ...rest, ...extras])].slice(0, FEATURES_MAX)
}

/** True when `features` (a bridge hello's) has `feature`, by name or through a marker that stands for it. */
export function bridgeHasFeature(features: readonly string[], feature: string): boolean {
  if (features.includes(feature)) return true
  if (features.includes(FEATURES_IMPLIED_3_FEATURE) && IMPLIED_3_BRIDGE_FEATURES.includes(feature)) return true
  if (IMPLIED_BRIDGE_FEATURES.includes(feature)) return features.includes(FEATURES_IMPLIED_FEATURE)
  return IMPLIED_2_BRIDGE_FEATURES.includes(feature) && features.includes(FEATURES_IMPLIED_2_FEATURE)
}

/**
 * After `ready`: whether the hello that went out (`sent`) should be sent again as `helloFeatures(all, relay)`. Only when
 * it matters: the relay would have taken a feature `sent` left out, or the relay no longer reads a marker in `sent`
 * after a rollback. A hello that merely names the retired ones is fine.
 */
export function helloNeedsResend(all: readonly string[], sent: readonly string[], relay: readonly string[]): boolean {
  for (const marker of [FEATURES_IMPLIED_FEATURE, FEATURES_IMPLIED_2_FEATURE, FEATURES_IMPLIED_3_FEATURE])
    if (sent.includes(marker) && !relay.includes(marker)) return true
  const want = helloFeatures(all, relay)
  return all.some((f) => bridgeHasFeature(want, f) && !bridgeHasFeature(sent, f))
}
