// The browser view's calls to the Mac (the Browser panel: the agent's own browser, live). The answers are frames, read with
// `client.onFrame('browser.frame' | 'browser.tabs' | 'browser.closed', ...)`: an unsequenced stream of their own, never stored, never
// replayed after a reconnect (a closed socket ends the view; opening again is a new tap, a new view_id). Like the terminal's, every
// call is signed or unsigned exactly as @talos-app/protocol's browser frames say, never queued and never retried.
import type { BrowserEv } from '../features/browser/types.ts'

export type BrowserInputHooks = {
  /** Called ONLY for a real `error{ref}` naming this frame, which can come well after it left. */
  refused(code: string, n: number): void
  /** Asked just before the frame goes on the socket: true means it is not to go at all. */
  cancelled?(): boolean
}

export interface BrowserClient {
  /**
   * Signs and sends `browser.open` and resolves once the Mac answered it (its first `browser.frame` or `browser.tabs`, or a
   * `browser.install` or `browser.closed`); rejects with `TalosClientError` when offline, not pinned or refused, or after 20 s of silence.
   */
  open(args: { viewId: string; maxW: number; maxH: number; install?: true }): Promise<void>
  /** Signs and sends `browser.close`. Fire and forget. */
  close(viewId: string): Promise<void>
  /** The credit (`browser.ack{upto}`): frames up to `upto` are drawn. Unsigned, best effort, never throws. */
  ack(viewId: string, upto: number): void
  /**
   * Signs and sends one `browser.input{n}` and resolves once it is ON THE SOCKET (or was cancelled). Rejects when it cannot go: it
   * is then never sent later. The refusal is listened for during APP_REQUEST_SETTLE_MS. Never queued, never retried here.
   */
  input(viewId: string, n: number, ev: BrowserEv, hooks: BrowserInputHooks): Promise<void>
}
