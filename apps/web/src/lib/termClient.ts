// The terminal view's calls to the Mac (piece 1: a read-only look at the agent's tmux pane). The answers are frames, read with
// `client.onFrame('term.opened' | 'term.key' | 'term.out' | 'term.closed', ...)`: they are an unsequenced stream of their own,
// never stored, never replayed after a reconnect (a closed socket ends the view; watching again is a new tap).
// `input` (piece 2) is the only call that sends a key, and only for a view opened with tier 'type'. It is at most once: signed,
// never queued, never retried, and the page (remote/input.ts) numbers and paces the frames.

export interface TermClient {
  /**
   * Signs and sends `term.open` for a view this device chose to open (one tap, one view). Resolves once the Mac answered it
   * (`term.opened`, or `term.closed` when it cannot show that pane); rejects with `TalosClientError` when offline, not pinned,
   * refused (`mac_offline`, `rate_limited`, `sig_invalid`, `stale`) or after 20 s of silence. Never queued, never retried.
   */
  open(args: {
    termId: string
    /** The agent's pane (`main` or a thread id) for view and type; NONE for a shell (a shell has no target, and the open is refused with one). */
    target?: string
    cols: number
    rows: number
    tier?: 'view' | 'type' | 'shell'
  }): Promise<void>
  /** Signs and sends `term.resume{from}`: the page draws again from byte offset `from` (after a lag). Fire and forget. */
  resume(termId: string, from: number): Promise<void>
  /** Signs and sends `term.resize{cols, rows}` for a shell (the owner's own window; the agent's pane is never resized). Fire and forget. */
  resize(termId: string, cols: number, rows: number): Promise<void>
  /** Signs and sends `term.close`. Fire and forget. */
  close(termId: string): Promise<void>
  /**
   * Signs and sends one `term.input{n}` for a type view and resolves once it is ON THE SOCKET (not when the Mac wrote it: that is
   * `term.input_ack`). Rejects when it cannot go (offline, not pinned): it is then never sent later. `refused(code, n)` is called ONLY
   * for a real `error{ref}` naming this frame (a socket that closes or an answer that never comes is not one). The result's `done()`
   * forgets the frame once its ack arrived. Never queued, never retried.
   */
  input(
    termId: string,
    n: number,
    bytes: Uint8Array,
    hooks: { refused(code: string, n: number): void },
  ): Promise<{ done(): void } | undefined>
  /** The credit (`term.ack{upto}`): bytes up to `upto` are drawn. Unsigned, best effort, never throws. */
  ack(termId: string, upto: number): void
}
