// The public types of the socket client: its options, the client itself, and what the queue keeps.
import type { DeviceKey } from '@talos-app/protocol'
import type { TalosClient, WaitingFiles } from './client.ts'
import type { createMetaStore } from './connectionMeta.ts'
import type { FetchLike } from './http.ts'
import type { Storage } from './storage.ts'

export type OutboxKind = 'message'
/** A line about a message the owner wrote that did not get through (socket-dispatch.ts `addLostMessageRow`). */
export type LostMessageRow = {
  /** What happened. */
  text: string
  /** The row's id without its `m_`. `part` counts the rows of a message too long for one. */
  id: (part: number) => string
  threadId: string
  /** The signed frame: what the owner wrote. */
  bytes: string
  at?: string
}

export type OutboxEntry = {
  /** Frame id (also the storage key). */
  id: string
  order: number
  kind: OutboxKind
  files?: WaitingFiles
  clientMsgId: string
  threadId: string
  /** The signed frame exactly as serialized. Resent unchanged. */
  bytes: string
  /**
   * When it was first written to a socket. `null`: never written. Absent (an entry saved by an older build): treated as
   * written, because that build did not say. Saved before the write, so a crash in between counts as written too.
   */
  writtenAt?: number | null
  /** On reload, wait for a retry (true) or keep a refused file without sending it again. */
  held?: true | 'final' | 'replace'
  /**
   * The owner tapped retry on a message that may already be delivered: the next send signs it again, which
   * clears this. One tap, one send.
   */
  tapped?: true
}
/** A message from the press of Send until the caller has its answer. Kept from before its row can be seen by a flush. */
export type NewSend = {
  files?: WaitingFiles
  draft?: Parameters<TalosClient['sendMessage']>[0]['draft']
  /** It is in the queue, or has been: put there once, by its own save or by a reconnect that read the saved row first. */
  queued: boolean
  written: boolean
  /** Its first write failed: that one is retried on a timer, the next failure waits for the owner's tap. */
  retried: boolean
  /** Set once the caller waits for a flush: ends that wait. */
  answer?: () => void
}
export type SocketClientOptions = {
  storage: Storage
  /** `wss://host/ws`; default derives from `location`. */
  wsUrl?: string
  fetchImpl?: FetchLike
  WebSocketImpl?: typeof WebSocket
  clientInfo?: { version: string; standalone: boolean; platform: string }
  /** Backoff: base ms, max ms, jitter 0..1 (random source injectable for tests). */
  backoff?: { baseMs?: number; maxMs?: number; random?: () => number }
  isVisible?: () => boolean
  /** How long a queued frame waits before the flush is tried again after a send that could not be saved (default 10 s). */
  flushRetryMs?: number
  /** How long a send still being saved holds back the ones pressed after it (default 10 s). */
  saveOrderCapMs?: number
  /** How long the probe, when the page comes back, waits for the relay's pong before the socket is replaced (default 10 s). */
  wakeProbeMs?: number
  /** How long a dial (connecting, or open and waiting for `ready`) may take before the client itself gives up on it (default HANDSHAKE_GIVE_UP_MS, 20 s). */
  handshakeGiveUpMs?: number
  /** How long a dial must have run before a page-back trigger may replace it (default DIAL_GIVE_UP_MS, 15 s). */
  dialGiveUpMs?: number
  /** How long a socket let go of may still deliver an inbox answer before its changes go out again (default 2 s). */
  inboxAnswerGraceMs?: number
  isOnline?: () => boolean
  now?: () => number
  /** Persisted render cache cap per thread. */
  cacheLimit?: number
}

export interface SocketClient extends TalosClient {
  readonly meta: ReturnType<typeof createMetaStore>
  /** Loads the cache and the device key, then connects (when a key exists). */
  /** `known`: the saved chats are read at once, and nothing connects before this settles. */
  /** `reuseKey`: the session gate just read this device's key and no wipe ran since. */
  start(opts?: { pinned?: boolean; known?: Promise<unknown>; reuseKey?: boolean }): Promise<void>
  /**
   * Creates the device key if this storage jar has none. Used by enrollment. `replace` throws the stored key away and
   * makes a new one: for a device the Mac revoked, whose old key the relay will never accept again.
   */
  ensureDevice(opts?: { replace?: boolean }): Promise<DeviceKey>
  deviceKey(): Promise<DeviceKey | null>
  /** Keeps the Mac's key as the setup link named it (its fingerprint), for what the Mac signs. */
  knowMac(fp: string): Promise<void>
  /** Calls `fn` whenever the queue is wiped (a sign-out that keeps nothing, or a replaced key): what a screen keeps in
   * memory for the same session must go too. Returns the way to stop listening. */
  onQueueWiped(fn: () => void): () => void
  setPinned(pinned: boolean): void
  /** Number of signed owner frames waiting for a connection or a pin. */
  outboxSize(): number
  /** Resends a failed owner message with the identical signed bytes. */
  retryMessage(clientMsgId: string): void
  /** Keep a copied message in the queue until a tap, including after a reload. */
  holdMessage(clientMsgId: string): Promise<void>
  /** Removes a message that never reached the Mac (queued or failed): from the outbox, the timeline and the failed list. */
  discardMessage(clientMsgId: string): Promise<void>
  /** Asks the Mac to re-upload media older than the relay buffer (`media.fetch`); `media.ready` follows. */
  fetchMedia(mediaId: string): void
}

export type Pending = {
  resolve: (seq: number | undefined) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

// Inbox Done/Snooze not yet acknowledged by the relay, newest per item; kept across reloads and sent on every `ready`.
export type InboxPatch = {
  state?: 'new' | 'read' | 'snoozed' | 'done'
  snoozeUntil?: string
  ifState?: 'new' | 'read' | 'snoozed' | 'done'
}
/** How the relay answered a queued inbox change: took it, could not save it (try again), or refused it for good. */
export type InboxOutcome = 'acked' | 'retry' | 'refused'
