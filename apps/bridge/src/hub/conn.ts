// One connection to the hub socket, and the constant-time text comparison its proofs use.
import { timingSafeEqual } from 'node:crypto'
import type { Socket } from 'node:net'
import type { PageUp } from './worker-files.ts'

export type Conn = {
  sock: Socket
  peer_pid?: number
  buf: string
  thread?: string
  features?: readonly string[]
  /** A PermissionRequest hook's connection: one `perm` request, no hello, closed after the answer. */
  perm?: AbortController
  /** The hook's request id and whether it said (`perm_over`) that its prompt has ended: its close then aborts with the reason `prompt_over`. */
  permId?: string
  permOver?: boolean
  /** The cards that closed when Claude Code took the sdk runner's ask back: the runner may still learn how it was answered. */
  permBack?: string[]
  /** An sdk request's connection: the runner's `perm_ack` settles this (false when the connection closes first or no ack comes in time). */
  permAck?: (taken: boolean) => void
  /** A Notification hook's connection: one `notify` line per connection (a second is ignored). */
  notified?: boolean
  /** A `talos-app` command's connection (or a browser call's): one line per connection. The relay call may outlast the hello wait. */
  cli?: boolean
  /** What the session's hello showed, kept to prove it again before a thread-session op that signs for it (hub/worker-files.ts). */
  proof?: { pid: number; nonce: string }
  /** Aborted when the connection closes: a call this connection is waiting on (request_secret) stops waiting. */
  gone?: AbortController
  /** The request_secret calls this connection is waiting on, by the call id its worker made: a `stop` with that id ends that one wait. */
  secretWaits?: Map<string, AbortController>
  /** Call ids a `stop` named before the request arrived (or after it ended): a request with one of them never waits. Bounded. */
  secretStopped?: Set<string>
  /** A page this session is sending in pieces (hub/worker-files.ts). */
  page?: PageUp
}

/** Constant-time comparison for the session nonce. */
export function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
