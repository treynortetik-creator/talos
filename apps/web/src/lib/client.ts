// The one interface the UI uses to talk to the app's state and to the relay. Seam: frozen.
//   `socketClient` implements it (hello/ready, replay, signed-bytes outbox, reconnect, history paging).
//   `lib/fakeClient.ts` is an in-memory implementation seeded from fixtures (`VITE_FAKE=1`).
// Components never import a client directly: they call `useTalos(selector)` and `useTalosClient()`.
import type {
  AgentConfigT,
  AttachmentRefT,
  CardActionT,
  CardT,
  ErrorCodeT,
  FrameOf,
  FrameType,
  InboxItemT,
  MessageRefT,
  MessageT,
  PresenceT,
  RouteReq,
  RouteRes,
  ThreadStatusT,
  ThreadT,
  ThreadTraceResponseT,
  ThreadUseT,
} from '@talos-app/protocol'
import { createContext, createElement, type ReactNode, useContext, useEffect, useRef } from 'react'
import { type StoreApi, useStore } from 'zustand'
import { shallow } from 'zustand/shallow'
import { bindAgentRestart } from '../features/agent-config/agentRestart.ts'
import type { BrowserClient } from './browserClient.ts'
import { bindMcpSignInClient } from './mcpSignInBinding.ts'
import { initialSchedulesSlice, type SchedulesClient, type SchedulesSlice } from './schedulesClient.ts'
import type { SecretClient } from './secretClient.ts'
import type { DraftSwap } from './storage.ts'
import type { TermClient } from './termClient.ts'
import type { TraceClient } from './traceClient.ts'
import type {
  AgentSignInClient,
  AgentsMdClient,
  BugReportClient,
  FilesClient,
  FolderClient,
  McpAddedClient,
  MemoryClient,
  MemoryFoldersClient,
  NyxReadClient,
  SearchClient,
  SpeakClient,
  VoiceLocalClient,
  WaitingClient,
  WidgetsClient,
} from './v2Client.ts'

/** `onProgress` gets 0..1 as bytes go out; `signal` cancels the upload. Both optional. */
export type UploadMeta = {
  uploadId?: string
  expectedHash?: string
  name: string
  durationMs?: number
  waveform?: string
  onProgress?: (fraction: number) => void
  signal?: AbortSignal
}

/** Rejections the relay or the Mac would send as `error{code}`; clients and the fake throw this. */
export class TalosClientError extends Error {
  readonly code: ErrorCodeT
  /** Per-field errors (`schedule_invalid`), so a form can show each under its field. */
  readonly fields: Array<{ path: string; message: string }> | undefined
  constructor(code: ErrorCodeT, message?: string, fields?: Array<{ path: string; message: string }>) {
    super(message ?? code)
    this.name = 'TalosClientError'
    this.code = code
    this.fields = fields
  }
}

/** Thrown before anything left the phone (offline, device not confirmed yet): nothing can have arrived, so a retry is safe. */
export class NotSentError extends TalosClientError {}

export type ConnectionState = 'connecting' | 'online' | 'offline' | 'unreachable'

/** Thrown when a signed request left the phone and no answer came (a timeout, a dropped socket): it may have run. */
export class NoAnswerError extends TalosClientError {}

export class RequestTimeoutError extends NoAnswerError {}

/** A search or history read can use device data after the connection fails or the Mac stops responding. */
export class SearchFallbackError extends TalosClientError {
  constructor(
    readonly reason: 'socket_offline' | 'timeout',
    message: string,
  ) {
    super('mac_offline', message)
  }
}

export type CatchupSummary = {
  since_seq: number
  threads: Array<{ thread_id: string; unread: number; last_ts: string | null; needs_you: boolean }>
  open_cards: number
  overnight?: { counts: Record<string, number> }
}

export type WaitingFiles = Record<string, File>
/** Everything the UI renders from. Immutable: every change produces a new object (and new arrays where changed). */
export type ClientState = {
  /** Local previews by message and media id. Never part of the render cache. */
  waitingFiles?: Record<string, WaitingFiles>
  fileProgress?: { id: string; current: number; total: number }
  connection: ConnectionState
  /** True once the device key has been pinned on the Mac; owner frames are held locally until then. */
  devicePinned: boolean
  deviceId: string | null
  presence: PresenceT
  config: AgentConfigT | null
  threads: ThreadT[]
  /** Messages per thread, oldest first. */
  messages: Record<string, MessageT[]>
  /** Live only, keyed by thread and bound to the last delivered reply. */
  nextMessages?: Record<string, { reply: string; text: string }>
  unread: Record<string, number>
  /** The relay's read mark per thread (`ready.read_upto`, then what this device marked). Absent from an older relay. */
  readUpto?: Record<string, number>
  /** When each thread was last used (ms), noted as a `catchup.reset` takes its rows away (lastUsed.ts). Persisted with the cache. */
  lastUsed?: Record<string, number>
  /**
   * After a `catchup.reset`: the relay's time (ms) of the oldest frame it still had. What this device missed for good is older
   * than that, in any thread. Null until that frame arrives. Persisted with the cache.
   */
  missedBefore?: number | null
  /** The relay's word on when each thread was last used and which ones sleep. Absent from an older relay. */
  threadUse?: ThreadUseT
  /**
   * The relay's clock minus this device's, in ms, as learned from the last `ready` (0 or absent: the same, or not known
   * yet). Card expiry times are the relay's and the Mac's, so anything that asks "has this card run out" adds this to
   * the device clock first.
   */
  clockOffset?: number
  statuses: Record<string, ThreadStatusT>
  cards: CardT[]
  inbox: InboxItemT[]
  /** The newest state an `inbox.update` frame gave each item, kept even when the store holds no row for it (the Done view lists items the store dropped). */
  inboxStates?: Record<string, InboxItemT['state']>
  /** Relay totals minus the open rows cached at the last list load. A stale tab can have a negative offset. */
  inboxCountOffsets?: RouteRes<'inboxList'>['counts']
  catchup: CatchupSummary | null
  lastSeq: number
  /** The relay's run `lastSeq` was counted in (`ready.seq_run`), saved with it. Absent from an older relay. */
  seqRun?: string
  /**
   * The most recent replacement of each thread's history. A local trim has its own identity: several can happen
   * at the same seq as the reader pages back and returns to the end.
   */
  windowCuts?: Record<string, number | { trimmedAt: number }>
  /** The relay's newest seq at the last `ready` (0 before one). `lastSeq` stays 0 on a device that has not caught up. */
  serverSeq?: number
  /** The last inbox load left items out (the list has a limit). */
  inboxTruncated: boolean
  /** Schedules tab state (docs/SCHEDULES.md S5). */
  schedules: SchedulesSlice
  /** What the RELAY supports (`ready.features`, e.g. 'health/1', 'share/1'); bridge features live on `presence.features`. */
  relayFeatures: string[]
  /** Counts the `ready` frames applied. A screen that must not decide on a cached snapshot waits for it to move. */
  readySeq?: number
  /**
   * From a `ready` that says the relay and this device differ until the last page of the catch-up. Until then `unread` counts rows that
   * are not loaded, so an open thread must not mark itself read (Timeline). It stays through a dropped link and is saved with the cache,
   * because those rows are still missing then; the next `ready` decides again. The relay sends no page when all that is new is for the
   * Mac only: a ping goes out behind each ask and its pong ends the wait (`awaitCatchup`), and a screen that waits on it still does
   * so for a moment, not for ever.
   */
  catchingUp?: boolean
  /** MCP Apps: the last durable `app.update` per view id (superseded / closed / revoked). Persisted with the cache. */
  appStates: Record<string, { state: 'superseded' | 'closed' | 'revoked'; reason?: string }>
}

export type CardResolveInput = {
  action: Exclude<CardActionT, 'expired'>
  /** Hash the UI recomputed from what it rendered (8.4). Never pass the card's own payload_hash. */
  payloadHash: string
  edited?: { fields: Array<{ key: string; value: string }>; body?: string }
  editedHash?: string
  /** Revise note. */
  note?: string
  /** Which button of a dialog card, as its index in the card's options. */
  choice?: number
  /** The owner's own words for a dialog card's free-text option (signed in the frame). */
  text?: string
  /** Photos and files that go with that option's answer, with `text` or alone (signed in the frame; ASK_FILES_FEATURE). */
  attachments?: AttachmentRefT[]
  /** A dialog card of several questions: one answer for each, in order (signed in the frame). */
  answers?: Array<{ choice: number; text?: string | undefined }>
  /**
   * "Always allow <kind>" (always-allow.ts): only with action 'primary' on a card that offers it (cardOffersAlways), and only when the
   * bridge says ALWAYS_ALLOW_FEATURE. Goes inside the signed frame.
   */
  always?: true
  /**
   * "Allow for this session": only with action 'primary' on a permission card the hook raised that offers it (`session_allow`). Goes inside
   * the signed frame, so only the owner's own tap carries it.
   */
  session?: true
  /** With `session`: the hash of the rules the button showed (protocol `sessionRulesHash`), signed in the frame so the bridge and the hook can tell a rewritten button. */
  sessionHash?: string
  /**
   * "Always allow" on a permission card's tool rule (always-allow-tools.ts): only with `session`, on a card whose `session_allow` names an
   * `always_scope`, and only when the bridge says ALWAYS_ALLOW_TOOLS_FEATURE. The hash of the rules AND the scope the button showed
   * (`alwaysToolHash`); goes inside the signed frame next to `always`.
   */
  alwaysHash?: string
}

/** Typed HTTP API (spec 3.8). Every shape comes from the route table in `@talos-app/protocol`. */
export interface TalosApi {
  catalog(): Promise<RouteRes<'catalog'>>
  connections: {
    list(): Promise<RouteRes<'connectionsList'>>
    create(body: RouteReq<'connectionCreate'>): Promise<RouteRes<'connectionCreate'>>
    get(id: string): Promise<RouteRes<'connectionGet'>>
    patch(id: string, body: RouteReq<'connectionPatch'>): Promise<RouteRes<'connectionPatch'>>
    delete(id: string): Promise<void>
    rotate(id: string): Promise<RouteRes<'connectionRotate'>>
    test(id: string): Promise<RouteRes<'connectionTest'>>
    credentials(id: string, fields: Record<string, string>): Promise<RouteRes<'connectionCredentials'>>
    deliveries(id: string): Promise<RouteRes<'connectionDeliveries'>>
  }
  /** `GET /api/inbox?tab=`. Refreshes the cached rows, tab counts and truncation flag. */
  inbox(tab: 'priority' | 'other'): Promise<RouteRes<'inboxList'>>
}

export type SendResult = { clientMsgId: string; state: 'sent' | 'queued' | 'held_unpinned' }

/** What a listener is told besides the frame. `catchup: true` marks a replay of what happened while this device was away: right for state, wrong for a banner, a sound or a pet reaction. */
export type FrameMeta = { catchup?: boolean }

export interface TalosClient {
  attachmentStorage?: import('./storage.ts').Storage
  /** Signs in to an MCP server (protocol mcp-signin.ts): the two signed frames; the app calls them through features/mcp-signin only. */
  mcpSignIn?: {
    start(server: string): Promise<{ ok: boolean; why?: string; url?: string }>
    complete(server: string, pasted?: string): Promise<{ ok: boolean; status: string; why?: string }>
  }
  /** Tells the Mac the owner is typing into a sleeping thread (`thread.warm`). Sent only while connected; nothing answers. */
  warmThread?(threadId: string): void
  readMainTrace?(after: number): Promise<Pick<ThreadTraceResponseT, 'events' | 'next_seq' | 'has_more'>>
  /** zustand vanilla store; `useTalos` subscribes through it. */
  readonly store: StoreApi<ClientState>

  handsfree?(args: import('@talos-app/protocol').HandsfreeRequest): Promise<FrameOf<'handsfree.result'>>
  /** Signs (device key, raw JSON) and sends a `message`; queues signed bytes in the outbox while offline. */
  sendMessage(args: {
    handsfree?: string
    threadId: string
    text: string
    attachments?: AttachmentRefT[]
    waitingFiles?: WaitingFiles
    /** Asked as the message is stored: the stored draft it was typed in, which changes in the same step. `done`: both are stored. */
    draft?: () => (DraftSwap & { done(): void }) | undefined
    /** Notes from Memory; the Mac checks each again before the agent may open it. */
    refs?: MessageRefT[]
    shareContent?: MessageT['share_content']
    replyTo?: string
    intent?: 'what_did_i_miss' | 'run'
    /** With `intent: 'run'`: the block the tap is for (protocol `RunBlockRef`). The Mac runs each tap once (by its message id). */
    runBlock?: { message_id: string; index: number }
    /** With `intent: 'run'` and a Mac that lists run-pane/1: run it in the Terminal pane (signed as `run_where`). */
    runWhere?: 'pane'
    /** Refuse (`NotSentError`, `mac_offline`) before anything is stored when the message could only be queued: a pane Run is never queued. */
    requireLive?: boolean
    /** "Ask again" on this card: the message's id says which card (protocol ask-again.ts). */
    aboutCard?: string
    /** The message's own id, for one written at an earlier address of this server: one that is here already is not sent again. */
    sameId?: string
  }): Promise<SendResult>
  /**
   * Subscribes to a frame type as it arrives from the relay (`reply`,
   * `card.update`, ...). State-bearing frames also update `store`; this is for things the store does not keep.
   */
  onFrame<T extends FrameType>(type: T, listener: (frame: FrameOf<T>, meta?: FrameMeta) => void): () => void
  readonly api: TalosApi
  /** Rejects with `TalosClientError` (`card_hash_mismatch`, `card_expired`, `open_in_app`, ...). */
  resolveCard(cardId: string, input: CardResolveInput): Promise<void>
  /** RFC 7386 merge patch against the current config rev. Rejects with `config_conflict` / `config_field_forbidden`. */
  patchConfig(patch: Record<string, unknown>): Promise<void>
  updateInbox(
    eventId: string,
    patch: { state?: InboxItemT['state']; snoozeUntil?: string; ifState?: InboxItemT['state'] },
  ): Promise<void>
  /**
   * Marks a thread read through the relay. With `needConnection` it does nothing and returns false when it could not be sent
   * (offline, or this device not pinned yet), so a row cannot look read while the relay still counts it unread. Without it
   * (reading a thread that is open) the badge clears at once and the mark goes out when the socket is back.
   * A message above `upToSeq` stays unread. A webhook item above it does too when `unreadThen` is given: the thread's count
   * at the moment `upToSeq` was taken. A menu passes it, for what arrives while it is open. An open thread leaves it out: it
   * has no row for the item, and its badge would stick.
   */
  markThreadRead(threadId: string, upToSeq: number, opts?: { needConnection?: boolean; unreadThen?: number }): boolean
  /**
   * Marks a thread unread (D36) through the relay, the only place the read mark can go down. False when it could not be
   * sent (offline, or this device is not pinned yet): nothing changes on screen then.
   */
  markThreadUnread(threadId: string): boolean
  /**
   * The owner is done with the `needs_you` the agent set on this thread (Mark done on Home). `since` is that status's own,
   * so a mark the agent sets later is not taken off. Goes from this screen at once, and to the relay now or when it is back.
   */
  markThreadDone(threadId: string, since: string): void
  /** Puts threads to sleep or wakes them, on every device. False when it could not be sent: nothing changes then. */
  setThreadsAsleep(threadIds: string[], asleep: boolean): boolean
  /** The last page has already arrived for the rows still held on this connection. */
  historyComplete?(threadId: string): boolean
  /**
   * Older messages from the relay buffer, or the Mac when beyond it.
   * `stale`: the relay wiped the cache window while the request was out, so the page was dropped and the caller should ask
   * again from what it holds now.
   */
  loadHistory(
    threadId: string,
    beforeSeq?: number,
  ): Promise<{ hasMore: boolean; unavailable?: 'mac_offline'; stale?: true }>
  /** The thread is on screen until the returned function is called. Once nothing shows it, its older rows go. */
  showThread?(threadId: string): () => void
  /** The only reader has settled at the end. Keep the unread boundary from when the chat opened. */
  trimThread?(threadId: string, openedThrough?: number): void
  /** A preview held in memory when there is no media server. */
  previewUrl?(id: string): string | undefined
  /** Uploads bytes to POST /api/media. `sha256` is the lowercase hex digest the bridge will verify. */
  uploadMedia(blob: Blob, meta: UploadMeta): Promise<AttachmentRefT>
  /** Signs a RAW object with the device key (adds device_id and osig). Pass every field, empty arrays included. */
  signOwnerFrame<T extends Record<string, unknown>>(frame: T): Promise<T & { device_id: string; osig: string }>
  /** Schedules (docs/SCHEDULES.md S5): the Schedules tab's calls to the Mac. */
  readonly schedules: SchedulesClient
  /** v2 search and memory seams (WP-V0). Optional until WP-V2 / WP-V5 land the socket versions; fakeClient has them. */
  readonly search?: SearchClient
  readonly memory?: MemoryClient
  /** Read aloud (the play button on an agent message). Absent on a client that cannot ask the Mac. */
  readonly speak?: SpeakClient
  /** "Behind the curtain": an SDK thread's kept items, paged by seq. Absent on a client that cannot ask the Mac. */
  readonly trace?: TraceClient
  /** The folder picker: folder names on the Mac. Absent on a client that cannot ask the Mac. */
  readonly folders?: FolderClient
  /** The Files pane: a read-only look at a thread's folder on the Mac. Absent on a client that cannot ask the Mac. */
  readonly files?: FilesClient
  /** The thread's AGENTS.md in its settings, on the Mac. Absent on a client that cannot ask the Mac. */
  readonly agentsMd?: AgentsMdClient
  /** Tools the owner adds from the app (the Mac must list `mcp-added/1`). Absent on a client that cannot ask the Mac. */
  readonly mcpAdded?: McpAddedClient
  /** Edits and withdraws messages the agent has not read (the Mac must list `waiting-messages/1`). Absent on a client that cannot ask the Mac. */
  readonly waiting?: WaitingClient
  /** The lists the agent made: read one, tick it. Absent on a client that cannot ask the Mac. */
  readonly widgets?: WidgetsClient
  /** Which folders Memory's Notes show, picked in Settings. Absent on a client that cannot ask the Mac. */
  readonly memoryFolders?: MemoryFoldersClient
  /** Nyx (/memory/nyx): sign-in, search and open through the Mac (the Mac must list `nyx-read/1`). Absent on a client that cannot ask the Mac. */
  readonly nyxRead?: NyxReadClient
  /** Settings > Other agents: signing in to an agent that is not Claude (the Mac says `agent_signin` in `workers.status`). */
  readonly agentSignIn?: AgentSignInClient
  /** Settings > Voice: the local voice's download, picker and sample (the Mac must list `voice-local/1`). */
  readonly voiceLocal?: VoiceLocalClient
  /** The bug reporter (Mac's versions and logs, and the signed post to the relay). Absent in a fake that does not model it. */
  readonly bugs?: BugReportClient
  /** The private card for a password or key, and Settings' Saved keys. Absent on a client that cannot ask the Mac. */
  readonly secret?: SecretClient
  /** The read-only terminal view of the agent's pane (piece 1 of the remote terminal). Absent on a client that cannot ask the Mac. */
  readonly term?: TermClient
  /** The Browser panel's calls: the agent's own browser on the Mac, live. Absent on a client that cannot ask the Mac. */
  readonly browser?: BrowserClient
  /**
   * CC-C3: signs and sends a raw owner frame (`session.control`) and resolves on the relay's ack; rejects with
   * `TalosClientError`. Optional so older clients keep compiling; the answer arrives as `session.control.result`.
   */
  sendOwnerFrame?(frame: Record<string, unknown>): Promise<void>
  /**
   * MCP Apps: signs and sends an `app.request`. Never queued and never retried (a stale request is refused by the Mac).
   * Resolves once the relay took it (ack, or 5 s of silence: the answer is an `app.response` frame, not an ack); rejects
   * with `TalosClientError` when offline, not pinned, or the relay refuses it (`error{ref}`).
   */
  sendAppRequest?(frame: Record<string, unknown>): Promise<void>
  /** Forces a reconnect attempt now ("Retry now"). */
  reconnect(): void
  /**
   * Stops the client. `keepQueue` says the session only ran out of time, so unsent messages stay in storage to go out after
   * sign-in; without it (a sign-out, a revoke, no reason given) a write still in flight takes its row back out.
   */
  close(opts?: { keepQueue?: boolean }): void
}

const ClientContext = createContext<TalosClient | null>(null)

export function ClientProvider({ client, children }: { client: TalosClient; children?: ReactNode }) {
  useEffect(() => bindMcpSignInClient(client), [client])
  useEffect(() => bindAgentRestart(client), [client])
  return createElement(ClientContext.Provider, { value: client }, children)
}

export function useTalosClient(): TalosClient {
  const client = useContext(ClientContext)
  if (!client) throw new Error('useTalosClient must be used inside <ClientProvider>')
  return client
}

/** The client, or null outside <ClientProvider>: for a part of the shell that also works without one. */
export const useOptionalTalosClient = (): TalosClient | null => useContext(ClientContext)

/**
 * Select a slice of client state. Return primitives or existing references; a selector that builds a new array or
 * object on every call re-renders on every change (select the source and derive with useMemo instead).
 */
export function useTalos<T>(selector: (state: ClientState) => T): T {
  return useStore(useTalosClient().store, selector)
}

/**
 * Like `useTalos`, but a selector that derives a list (a filter, a map) may build a new array on every call: the component
 * re-renders only when an item differs by reference, so a change elsewhere in the store does not wake it.
 */
export function useTalosShallow<T>(selector: (state: ClientState) => T): T {
  const last = useRef<T | undefined>(undefined)
  return useStore(useTalosClient().store, (state) => {
    const next = selector(state)
    if (last.current !== undefined && shallow(last.current, next)) return last.current
    last.current = next
    return next
  })
}

export const EMPTY_PRESENCE: PresenceT = { bridge_online: false, last_seen: null, queue_depth: 0 }

export function initialClientState(): ClientState {
  return {
    connection: 'connecting',
    devicePinned: false,
    deviceId: null,
    presence: EMPTY_PRESENCE,
    config: null,
    threads: [],
    messages: {},
    unread: {},
    statuses: {},
    cards: [],
    inbox: [],
    catchup: null,
    lastSeq: 0,
    inboxTruncated: false,
    schedules: initialSchedulesSlice(),
    relayFeatures: [],
    appStates: {},
  }
}
