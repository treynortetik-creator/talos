// What the hub files share: the socket shapes, the timing and size constants, the frame sets that decide who may send
// or receive what, and the rejection error. hub.ts re-exports the pieces other code imports from it.
import { FRAME_SETS } from '@talos-app/protocol'
import type { Session } from '../auth/contract.ts'
import type { RelayEnv } from '../env.ts'
import type { AppFrameContext, BridgeFrameContext, Clock, Logger } from '../services.ts'
import type { FileMediaStore } from './media.ts'
import type { CorePush } from './push.ts'
import type { Store } from './store.ts'

/** App frames whose module handlers do the durable write, so the hub runs them before it acks (see `inbox.update`). */
export const HANDLERS_RUN_BEFORE_ACK: ReadonlySet<string> = FRAME_SETS.handlersFirst

export interface Conn {
  /** `compress`: pack this frame, for a client that agreed to it (index.ts perMessageDeflate). */
  send(text: string, compress?: boolean): void
  close(code: number, reason?: string): void
  terminate(): void
  /** Bytes queued on the socket and not yet written (the real socket knows; a fake may not). The terminal stream reads it. */
  bufferedAmount?(): number
}

export const CATCHUP_PAGE = 200
export const REF_TTL_MS = 10 * 60_000
export const HANDSHAKE_MS = 10_000
/**
 * The fast keepalive for a desktop page whose hello lists KEEPALIVE_LATE_FEATURE. Also the relay's timer tick.
 */
export const PING_MS = 5_000
/**
 * What every other socket is told: the Mac's bridge, a page from before KEEPALIVE_LATE_FEATURE and anything that did not say. Their
 * watchdogs have no rule for a timer that runs late (a hidden tab), so a 5 s beat would read as silence and cut a healthy link.
 * The bridge keeps this rate until it has its own late-tick rule.
 */
export const LEGACY_PING_MS = 25_000
/**
 * In an app's `hello.client.features`: this page forgives a keepalive timer that fires late (a hidden tab), so it can take the 5 s
 * beat. The web client sends the same string (apps/web/src/lib/socket-constants.ts); each side's test pins it.
 */
export const KEEPALIVE_LATE_FEATURE = 'keepalive-late/1'
/**
 * Which keepalive an app socket gets, from the `platform` and `features` its hello names. Only a page that says it is a desktop AND
 * lists KEEPALIVE_LATE_FEATURE gets the fast one; a phone, an older page, and a client that did not say get the slow one.
 */
export const pingMsForPlatform = (platform: string, features?: readonly string[]): number =>
  platform === 'desktop' && features?.includes(KEEPALIVE_LATE_FEATURE) === true ? PING_MS : LEGACY_PING_MS
export const DEAD_MS = 75_000
export const QUEUE_CAP = 500
export const TWO_STAGE_KEY = 'bridge_two_stage' // set once the bridge sends a `consumed` ack
export const BURST = 60
export const RATE_PER_S = 30
export const BACKLOG_AFTER_MS = 15 * 60_000
export const SESSION_STOPPED_AFTER_MS = 5 * 60_000
export const QUEUED_AFTER_MS = 30_000
export const RESEND_MS = [5_000, 30_000, 120_000]
// Consumable: kept until the bridge records it (docs/CLAUDE-CODE.md C2.5: for a session or thread control, an agent recover
// or a plugin add, until its result is recorded). All of it is read off the protocol's FRAME_TABLE.
export const CONSUMABLE = FRAME_SETS.consumable

/** What an UNPINNED app socket may receive and send: enough to finish pairing and nothing of the owner's data. */
export const PAIRING_OUT = FRAME_SETS.pairingOut
export const PAIRING_IN = FRAME_SETS.pairingIn
/**
 * App frames that show a person at the device, for the "last used" time. An action the owner took (send, resolve a card,
 * change a setting, mark unread) or a "visible" report, which the app sends on a touch, a key or a
 * return to the screen. Not here: ping/pong, catch-up, history, media and read marks, which an app sends by itself.
 */
export const SHOWS_A_PERSON = FRAME_SETS.showsPerson

/**
 * Whether this socket is due a ping on this tick, and if so notes it. The relay ticks at PING_MS, the fastest rate; a slower
 * socket takes the tick nearest its own interval (a timer that fires a little early still counts).
 */
export function pingDue(a: Pick<AppConn, 'pingMs' | 'pingedAt' | 'clientPingAt'>, now: number): boolean {
  // Let a client sending its own pings lead. Allow half a beat for jitter, then cover a throttled or older page.
  if (a.clientPingAt !== undefined && now - a.clientPingAt < 1.5 * a.pingMs) return false
  if (now - a.pingedAt + PING_MS / 2 < a.pingMs) return false
  a.pingedAt = now
  return true
}

export type AppConn = {
  id: string
  conn: Conn
  ip: string
  session: Session | null
  deviceId: string | null
  authed: boolean
  /** How often this socket is pinged, and what its `ready` says (pingMsForPlatform of its hello; the slow rate until then). */
  pingMs: number
  /** Relay clock time of the last ping sent to this socket. */
  pingedAt: number
  clientPingAt?: number
  visible: boolean
  /** Relay clock time of the last sign someone is at this screen: a hello, or any visibility frame (the web app re-sends one on activity). */
  activeAt: number
  lastInbound: number
  queue: string[]
  draining: boolean
  tokens: number
  refilledAt: number
  handshake: unknown
  /** The session's device is not pinned (yet): it gets an empty `ready` and may only finish pairing. */
  limited: boolean
  helloSeq: number
  /** The relay's run `helloSeq` was counted in, as the app says it (went-back.ts). */
  helloRun?: string | undefined
  /** True before 0.1.36 (the first to read more than 40 threads), false for a known newer reader, unknown for an unversioned build. */
  legacyThreads?: boolean
  /** The hello listed WIDE_FEATURES_FEATURE: this app reads up to FEATURES_MAX features, so it gets the bridge's whole list. */
  wideFeatures: boolean
  /** The hello listed QUIET_LINES_FEATURE: this app is sent a `quiet.lines` frame (ephemeral; an older app never sees one). */
  quietLines: boolean
  /** The hello listed THREAD_SLEEP_FEATURE: this app is sent `thread.sleep`. */
  threadSleep: boolean
  /** The hello listed CARD_CODE_FEATURE: this page draws a pairing code, so it may be sent `card.code` (an older page never is). */
  cardCode: boolean
  /** The hello listed SESSION_THREAD_COMMANDS_FEATURE: this app is sent `session.thread_inventory` (ephemeral; an older app never sees one). */
  threadCommands: boolean
  /** The hello listed SESSION_LISTS_HELD_FEATURE: a list the Mac says is the same is sent to this app only now and then. */
  listsHeld: boolean
  /** The hello listed SECRET_CARD_FEATURE: this page draws the private card, so it may send `secret.give` (an older page never does). */
  secretCard: boolean
  /** The hello listed REPLY_PARTIAL_FEATURE: this app is sent `reply.partial` while it is on screen (ephemeral; an older app never sees one). */
  replyPartial: boolean
  /** The hello listed REPLY_PIECES_FEATURE: this app also takes a `reply.partial` that holds only what was added. */
  replyPieces: boolean
  /** The conversations this app says it has open (`visibility.open`); an older app says none. */
  open: readonly string[]
  /** The hello listed CATCHUP_SNAPSHOT_FEATURE: a long absence is answered with one `catchup.snapshot`, not every missed frame. */
  catchupSnapshot: boolean
  /** Reads messages with more than ten files. */
  messageFiles: boolean
}
export type BridgeConn = {
  id: string
  conn: Conn
  ip: string
  authed: boolean
  /** The relay closed this socket before it signed in. Nothing it sends afterwards is read (see `refuseBridge`). */
  refused: boolean
  /** The socket has closed (either side). A hello whose signature check finishes after this is dropped: no ghost bridge. */
  closed: boolean
  keyId: string
  /** When its hello was accepted, on the relay's clock (0 until then). */
  since: number
  lastInbound: number
  handshake: unknown
  /** `hello.client.features`, echoed in `ready` and `presence` (docs/SCHEDULES.md S1.5). */
  features: string[]
}

export const HISTORY_REQ_TTL_MS = 2 * 60_000
export const HISTORY_FRAME_ID_MS = 24 * 3600_000

/**
 * `forward`: a history request that pages newer (`after_id`), so its page keeps the oldest end when it is cut to fit.
 * `scrollBack`: the app's own scroll-back (no id, no `before_ts`), whose cursor is the lowest seq on the page.
 */
export type Ref = {
  socketId: string
  threadId: string | null
  at: number
  volatile?: boolean
  forward?: boolean
  scrollBack?: boolean
}

/**
 * Notes which socket sent a frame id. A live entry for a stored frame (not volatile, inside REF_TTL_MS) is never replaced: a later
 * request that reuses the id of an owner frame must not take its place (a pairing code finds the tap's socket by it).
 */
export function noteRef(refs: Map<string, Ref>, frameId: string, ref: Ref, now: number): void {
  const old = refs.get(frameId)
  if (old && !old.volatile && now - old.at <= REF_TTL_MS) return
  refs.set(frameId, ref)
}
export type AppHandler = (frame: never, ctx: AppFrameContext) => void | Promise<void>
export type BridgeHandler = (frame: never, ctx: BridgeFrameContext) => void | Promise<void>

/** A rejection with a protocol error code (WS: error frame; HTTP: 400). */
export class FrameRejected extends Error {
  constructor(
    readonly code: 'bad_frame' | 'internal',
    message: string,
  ) {
    super(message)
  }
}

/** A visible screen with no activity report for this long is not someone being there (pushes go to the phone). */
export const PRESENCE_WINDOW_MS = 60_000

export type HubDeps = {
  store: Store
  clock: Clock
  log: Logger
  env: RelayEnv
  push: CorePush
  media: FileMediaStore
}
