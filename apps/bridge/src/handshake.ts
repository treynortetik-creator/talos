// Bridge side of the WebSocket handshake (spec 3.4, 5.4): challenge -> hello (Ed25519 over the challenge string).
import {
  ACCOUNT_SWITCH_FEATURE,
  AGENTS_MD_FEATURE,
  ALWAYS_ALLOW_2_FEATURE,
  ALWAYS_ALLOW_FEATURE,
  ALWAYS_ALLOW_TOOLS_FEATURE,
  ASK_TABS_FEATURE,
  ATTEST_FEATURE,
  BROWSER_CLICK_MODS_FEATURE,
  BROWSER_POINT_FEATURE,
  BROWSER_VIEW_FEATURE,
  CARD_CODE_FEATURE,
  DRIVING_FEATURE,
  FILES_EDIT_FEATURE,
  FILES_FEATURE,
  FILES_PUT_FEATURE,
  FILES_SENT_FEATURE,
  FOLDERS_FEATURE,
  type Frame,
  GENERIC_SELECT_FEATURE,
  HEALTH_FEATURE,
  HEARTBEAT_FEATURE,
  HOST_LINUX_FEATURE,
  HOST_MAC_FEATURE,
  HOST_WINDOWS_FEATURE,
  type Host,
  LINKED_THREADS_FEATURE,
  MAIN_CONTROL_FEATURE,
  MAIN_TRACE_FEATURE,
  MCP_ADDED_FEATURE,
  MCP_SERVERS_FEATURE,
  MCP_SIGN_IN_FEATURE,
  MEMORY_FEATURE,
  MEMORY_GRAPH_FEATURE,
  MEMORY_ROOTS_FEATURE,
  MESSAGE_FILES_FEATURE,
  NATIVE_ACT_DEVICE_FEATURE,
  NATIVE_ACT_FEATURE,
  NYX_AGENTS_FEATURE,
  NYX_READ_FEATURE,
  newUlid,
  ORIGINAL_TS_FEATURE,
  PEER_FEATURE,
  PLUGIN_ADD_FEATURE,
  PLUGIN_ADD_TARGET_FEATURE,
  PROBLEMS_FEATURE,
  PROBLEMS_INSTALL_FEATURE,
  PROBLEMS_OWN_ATTACHED_FEATURE,
  PROJECTS_FEATURE,
  READINESS_FEATURE,
  READY_WIDE_FEATURE,
  RUN_FEATURE,
  RUN_PANE_FEATURE,
  SCHEDULES_FEATURE,
  SCHEDULES_FEATURE_V2,
  SEARCH_FEATURE,
  SESSION_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  SESSION_TURN_THREAD_FEATURE,
  SESSION_TYPE_COMMAND_FEATURE,
  SESSION_TYPE_SKILL_FEATURE,
  SETTINGS_LOCK_FEATURE,
  SIDE_CHAT_FEATURE,
  SPEAK_FEATURE,
  SUBTHREADS_FEATURE,
  signChallenge,
  TERM_SHELL_FEATURE,
  TERM_TYPE_FEATURE,
  TERM_VIEW_FEATURE,
  THEMES_V2_FEATURE,
  THEMES_V3_FEATURE,
  THREAD_SESSIONS_FEATURE,
  THREAD_TRACE_FEATURE,
  THREAD_TRACE_PAGE_FEATURE,
  THREADS_FEATURE,
  TURN_PUSH_FEATURE,
  USAGE_SPEND_FEATURE,
  VOICE_LOCAL_FEATURE,
  WAITING_EDIT_FEATURE,
} from '@talos-app/protocol'
import { isLoopbackUrl } from './config.ts'

import type { KeyMaterial } from './keys.ts'
import { ownerHost } from './platform.ts'
import { supportsPhoneMainControl } from './supervisor/lock.ts'

/**
 * `hello.client.features`: what THIS bridge implements right now. Search and memory need the
 * FTS5 probe; driving mode is the reply path (always on); health is advertised once WP-V1's beat runs. Most important
 * first: an older relay or app sees the first FEATURES_MAX_V1; the hello itself is cut to what the relay takes (helloFeatures).
 */
/**
 * What kind of computer this is (packages/protocol/src/host.ts): the app's wording follows it. The Windows PC is Talos's own
 * distro, by root's marker (platform.ts), not any WSL: a developer's WSL Ubuntu gets the terminal's words (Pantheon 2026-11-14).
 */
export function hostFeature(host: Host = ownerHost()): string {
  return host === 'mac' ? HOST_MAC_FEATURE : host === 'windows' ? HOST_WINDOWS_FEATURE : HOST_LINUX_FEATURE
}

export function bridgeFeatures(svc: {
  independentOfMain?: boolean
  paths?: { home: string }
  search?: { available: boolean } | undefined
  memory?: { available: boolean } | undefined
  /** An SDK thread's trace is kept (the runner is on): the app may offer "Behind the curtain". */
  threadTrace?: { available: boolean; mainAvailable?: boolean } | undefined
  health?: { available: boolean } | undefined
  speak?: { available: boolean } | undefined
  /** Voice on this Mac (src/voice): a live main bridge on a Mac, the one that answers `voice.local`. */
  voiceLocal?: { available: boolean } | undefined
  /** The folder picker (src/folders): present on a live main bridge, which is the one that answers `fs.list`. */
  folders?: { available: boolean } | undefined
  /** The Files pane (src/files): present on a live main bridge, which is the one that answers `files.*`. */
  files?: { available: boolean } | undefined
  /** The thread's AGENTS.md in its settings (src/files/agents-md.ts): present beside the Files pane, on a live main bridge. */
  agentsMd?: { available: boolean } | undefined
  /** Uploads into a thread's folder (src/files/put.ts): beside the Files pane, on a live main bridge. */
  filesPut?: { available: boolean } | undefined
  /** The files sent in Talos (src/files/sent.ts): from history, on the live bridge. */
  filesSent?: { available: boolean } | undefined
  /** Which folders Notes shows (src/memory/roots.ts): a live main bridge. */
  memoryRoots?: { available: boolean } | undefined
  mcpAdded?: { available: boolean } | undefined
  /** Editing and withdrawing messages nobody has read (src/waiting-messages.ts): a live main bridge. */
  waiting?: object | undefined
  /** Signing in to Nyx for the Memory view (src/nyx-signin.ts): listed only once this Mac can take the sign-in's result. */
  nyxRead?: { available: boolean } | undefined
  /** Adding Nyx to agents (src/nyx-agents): listed beside nyx-read/1 on a Mac that can do it. */
  nyxAgents?: { available: boolean } | undefined
  /** Problem reports (docs/ERRORS.md): present on a live bridge, which is the one that files them. */
  problems?: unknown
  /** Linked agents (src/peer): present on a live main bridge, which is the one that takes `peer.message`. */
  peers?: unknown
  /** Run in the terminal pane (src/pane-run.ts): only while the Mac app's run channel answers. */
  paneRun?: { available: boolean } | undefined
  /** The read-only terminal view (src/term): the live main bridge with tmux. */
  term?: { available: boolean; canType?: boolean; canShell?: boolean } | undefined
  /** The browser panel (src/browser): there when this bridge runs a browser, up or down (an open then says why). */
  browser?: object | undefined
  /** "Add plugin to agent" (src/plugins): present on a live main bridge, which is the one that answers `plugin.add.request`. */
  agentPlugins?: unknown
  /** A session's pane the bridge can type a built-in into (src/session/typed-command.ts): a live main bridge with tmux. */
  panes?: unknown
  /** Sub-threads: advertised only while the Mac app reports it checks a sub-thread's folder (workers.json). */
  config?: { subthreadsSupported?(): boolean; projectsSupported?(): boolean }
}): string[] {
  // Order matters: a page that reads only the first FEATURES_MAX_V1 (the relay passes an older one that many) loses the
  // tail. The keep-list comes first (APP_KEEP_FEATURES in test/features-budget.test.ts: what an older page cannot do
  // without), then the rest; a new feature goes at the end, where it is the one an older page goes without.
  return [
    hostFeature(),
    THREADS_FEATURE,
    THREAD_SESSIONS_FEATURE,
    SESSION_FEATURE,
    RUN_FEATURE,
    ORIGINAL_TS_FEATURE,
    DRIVING_FEATURE,
    ...(svc.config?.subthreadsSupported?.() ? [SUBTHREADS_FEATURE] : []),
    ...(svc.config?.projectsSupported?.() ? [PROJECTS_FEATURE] : []),
    SCHEDULES_FEATURE,
    SCHEDULES_FEATURE_V2,
    HEARTBEAT_FEATURE,
    NATIVE_ACT_FEATURE,
    ...(svc.search?.available ? [SEARCH_FEATURE] : []),
    ...(svc.memory?.available ? [MEMORY_FEATURE] : []),
    // the 3D graph of the notes: whenever the memory browser is there to build it
    ...(svc.memory?.available ? [MEMORY_GRAPH_FEATURE] : []),
    ...(svc.health?.available ? [HEALTH_FEATURE] : []),
    // always on once installed: with no TTS command the button explains it, which needs the Mac to answer
    ...(svc.speak?.available ? [SPEAK_FEATURE] : []),
    ...(svc.problems ? [PROBLEMS_FEATURE] : []),
    ...(svc.folders?.available ? [FOLDERS_FEATURE] : []),
    ...(svc.files?.available ? [FILES_FEATURE] : []),
    ...(svc.agentsMd?.available ? [AGENTS_MD_FEATURE] : []),
    ...(svc.filesPut?.available ? [FILES_PUT_FEATURE] : []),
    ...(svc.filesSent?.available ? [FILES_SENT_FEATURE] : []),
    ...(svc.memoryRoots?.available ? [MEMORY_ROOTS_FEATURE] : []),
    ...(svc.mcpAdded?.available ? [MCP_ADDED_FEATURE] : []),
    SETTINGS_LOCK_FEATURE,
    ALWAYS_ALLOW_FEATURE,
    ...(svc.problems ? [PROBLEMS_INSTALL_FEATURE] : []),
    ...(svc.peers ? [PEER_FEATURE] : []),
    // the form in Settings > Plugins is shown only to a bridge that lists it (an older one would ignore the frame); before attest/1
    ...(svc.agentPlugins ? [PLUGIN_ADD_FEATURE] : []),
    // the same service takes `target: {thread}` on that frame (one thread only): an app sends a thread target only to a bridge that lists this
    ...(svc.agentPlugins ? [PLUGIN_ADD_TARGET_FEATURE] : []),
    // the config takes every stock theme id (themes/2: iris and harbor; themes/3: all): always on, last, where an older page goes without it
    THEMES_V2_FEATURE,
    THEMES_V3_FEATURE,
    // reads the newer Always allow kinds (generic, schedule, config); before attest/1, which a test pins last
    ALWAYS_ALLOW_2_FEATURE,
    // reads `always_allow_tools` and takes `always` on a permission card; before attest/1, which a test pins last
    ALWAYS_ALLOW_TOOLS_FEATURE,
    // files the log and error lines of the owner's own report (R1-6); before attest/1, which a test pins last
    ...(svc.problems ? [PROBLEMS_OWN_ATTACHED_FEATURE] : []),
    // sends one turn.push at a dedicated thread's turn end and reads a relay ready past 20 features (router/turn-push.ts): only the relay
    // reads it, so an older page that goes without it misses nothing; before attest/1, which a test pins last
    TURN_PUSH_FEATURE,
    // asks the relay whether it takes a card of several questions (dialog-card.ts) and reads its answer past 20; only the relay reads it, like
    // the one above; before attest/1, which a test pins last
    ASK_TABS_FEATURE,
    READINESS_FEATURE,
    // signs in to an MCP server that asks for it (mcp-signin-reads.ts); the app sends the frames only when listed
    MCP_SIGN_IN_FEATURE,
    // the same for the generic menu card (dialog-card.ts); before attest/1, which a test pins last
    GENERIC_SELECT_FEATURE,
    // the same for the account-switch card (dialog-card.ts); before attest/1, which a test pins last
    ACCOUNT_SWITCH_FEATURE,
    // asks the relay whether it reads the company spend meter's dollars (`rate_limits[].used_usd`, `limit_usd`, `period`) and reads its answer
    // past 20; only the relay answers it; before attest/1, which a test pins last
    USAGE_SPEND_FEATURE,
    // asks the relay whether it reads `session.state.turn_thread_id` (the thread SDK Main's turn answers) and reads its answer past 20; only the
    // relay answers it; before attest/1, which a test pins last
    SESSION_TURN_THREAD_FEATURE,
    // sends an SDK thread's own `/` list (`session.thread_inventory`) to a relay that names it back in `ready`, and reads only that answer; only the
    // relay and the apps that list it read the frame; before attest/1, which a test pins last
    SESSION_THREAD_COMMANDS_FEATURE,
    // checks a native.act signed by a phone's certified act-device key; only the relay reads it. Before attest/1, which a test pins last
    NATIVE_ACT_DEVICE_FEATURE,
    // a `peer link` card's pairing code goes to the approving app through the relay (card-code.ts); before attest/1, which a test pins last
    CARD_CODE_FEATURE,
    // shows the linked-thread hand-off controls (#1334): always on; before attest/1, which a test pins last
    LINKED_THREADS_FEATURE,
    // sends SDK Main's tool servers (`session.mcp_servers`); asks the relay whether it passes the frame, and reads its answer past 20. Before attest/1, which a test pins last
    MCP_SERVERS_FEATURE,
    ...(svc.files?.available ? [FILES_EDIT_FEATURE] : []),
    // edits and withdraws messages nobody has read; before attest/1, which a test pins last
    ...(svc.waiting ? [WAITING_EDIT_FEATURE] : []),
    // takes up to 30 files on one message; before attest/1, which a test pins last
    MESSAGE_FILES_FEATURE,
    // answers a phone's attest.request (BYOR phase 4): last, where an older page goes without it
    ATTEST_FEATURE,
    // last: an older page goes without it. Only while the Mac app's run channel is connected
    ...(svc.paneRun?.available ? [RUN_PANE_FEATURE] : []),
    // reads `session.control {action:'type_command'}`; before the terminal view, whose features the tests pin last
    ...(svc.panes ? [SESSION_TYPE_COMMAND_FEATURE, SESSION_TYPE_SKILL_FEATURE] : []),
    // after everything else: a page that reads only the first 20 goes without it, as it goes without the view
    ...(svc.term?.available ? [TERM_VIEW_FEATURE] : []),
    // typing into the pane (piece 2): only when the Mac can write keys; it follows the view, so an older page goes without it too
    ...(svc.term?.available && svc.term.canType ? [TERM_TYPE_FEATURE] : []),
    // a login shell on the Mac app's shell.sock (piece 3): last of all, after typing, so an older page goes without it too
    ...(svc.term?.available && svc.term.canShell ? [TERM_SHELL_FEATURE] : []),
    // the browser panel, whether or not Chrome answers just now: newest, so an older page goes without it first
    ...(svc.browser ? [BROWSER_VIEW_FEATURE] : []),
    // a click's `mods` (Cmd-click opens a link in a new tab): a page sends them only to a bridge that lists this, since an older
    // bridge's strict schema refuses a click that has them. Near the end, so an older page goes without it first
    ...(svc.browser ? [BROWSER_CLICK_MODS_FEATURE, BROWSER_POINT_FEATURE] : []),
    // Settings > Voice shows its download, picker and sample only to a bridge that lists this (an older one would refuse the frame)
    ...(svc.voiceLocal?.available ? [VOICE_LOCAL_FEATURE] : []),
    // an SDK thread's trace ("Behind the curtain"): newest, so an older page goes without it first
    ...(svc.threadTrace?.available ? [THREAD_TRACE_FEATURE, THREAD_TRACE_PAGE_FEATURE] : []),
    ...(svc.threadTrace?.mainAvailable ? [MAIN_TRACE_FEATURE] : []),
    ...(supportsPhoneMainControl(svc) ? [MAIN_CONTROL_FEATURE] : []),
    // can take a Nyx sign-in's result through the relay (nyx.connect / nyx.callback): newest, so an older page goes without it first
    ...(svc.nyxRead?.available ? [NYX_READ_FEATURE] : []),
    ...(svc.nyxAgents?.available ? [NYX_AGENTS_FEATURE] : []),
    // reads a relay `ready` of up to 64 features (the relay's own list past 20); only the relay reads it. A list over
    // FEATURES_MAX makes room for it (helloFeatures), and test/features-budget.test.ts says so before the list is full
    READY_WIDE_FEATURE,
    // a side chat marked `drops` is removed after a day without a message (side-chat-drop.ts): newest, so an older page goes without it first
    ...(svc.config?.subthreadsSupported?.() ? [SIDE_CHAT_FEATURE] : []),
  ]
}

type Challenge = Extract<Frame, { type: 'challenge' }>

/**
 * The signature covers `relay_host`, so a challenge naming another host would let a rogue server obtain a signature
 * that is valid there. Refuse it. Loopback URLs (dev and tests) are exempt: their host is never the public name.
 */
export function challengeHostOk(relayUrl: string, challenge: Pick<Challenge, 'relay_host'>): boolean {
  if (isLoopbackUrl(relayUrl)) return true
  const u = new URL(relayUrl)
  const want = u.host.toLowerCase()
  const got = challenge.relay_host.toLowerCase()
  return got === want || got === u.hostname.toLowerCase()
}

export async function buildHello(args: {
  challenge: Challenge
  key: KeyMaterial
  client: { name: string; version: string }
  /** Optional capabilities for `hello.client.features`, e.g. 'schedules/1' (docs/SCHEDULES.md S1.5). */
  features?: readonly string[]
  agentConfigRev: number
  /** A replaced bridge asking back in: the relay turns it away while another bridge is connected (`BRIDGE_STANDBY_FEATURE`). */
  standby?: boolean
  /** The highest event number seen from this relay (relay-seq-memo.ts); 0 or absent: none, and it is left out. */
  seenSeq?: number
  now: () => number
}) {
  const sig = await signChallenge(args.key.privateKey, {
    nonce: args.challenge.nonce,
    relay_host: args.challenge.relay_host,
    server_time: args.challenge.server_time,
  })
  return {
    v: 1 as const,
    type: 'hello' as const,
    id: newUlid(),
    ts: new Date(args.now()).toISOString(),
    role: 'bridge' as const,
    key_id: args.key.keyId,
    sig,
    client: args.features?.length ? { ...args.client, features: [...args.features] } : args.client,
    agent_config_rev: args.agentConfigRev,
    ...(args.standby ? { standby: true as const } : {}),
    ...(args.seenSeq ? { seen_seq: args.seenSeq } : {}),
  }
}
