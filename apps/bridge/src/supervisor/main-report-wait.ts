// The turn Main's child opens by itself when a background agent ends: Main reads the agent's result there and tells the owner. A change
// that ends the child (the terminal, another model) must not fall between the agent's end and that turn's result, or the report is lost.
//
// The CLI itself says when it is done: with SESSION_STATE_ENV set, `session_state_changed` reads `running` from the first turn until no
// agent works, every report is out and nothing more is queued, and only then `idle`. Between an agent's end and its report it can be
// silent for long and for many reasons (the owner's prompt hooks run before `init`, then the model thinks), and it stays `running` through
// all of them. Recorded from 2.1.299 and 2.1.355 against a stub API. A background shell command does not keep it `running`.
//
// A CLI that says no state is read from its turns: `init` opens one and a result ends it. An agent that ends while another turn runs gets
// its own turn only after that turn's result, and two that end together get an `init`, an EMPTY result, and then the real turn's `init`,
// so a result never ends the wait at once. A slow prompt hook cannot be seen there. `status` does not count: a permission change says one.

/** Makes the CLI say `session_state_changed`; set for Main's child (main-sdk-options.ts). */
export const SESSION_STATE_ENV = { CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' } as const
/** How long the report turn may take to open after an agent's end, a turn's result or `idle`, when the CLI does not say it is running. */
export const REPORT_OPEN_MS = 3_000
/** The longest an open turn that says nothing holds the change: a result that never comes must not hold it for ever. */
export const REPORT_TURN_MS = 10 * 60_000

export class ReportWait {
  /** An agent ended in this child. It stays set: nothing says which later turn carries which report. */
  private ended = false
  /** What the CLI last said of itself; undefined: it never did. */
  private running: boolean | undefined
  private until = Number.NEGATIVE_INFINITY

  /** `now`: monotonic ms. */
  constructor(private readonly now: () => number) {}

  agentEnded(): void {
    this.ended = true
    // never shortens the wait for a turn that is open already
    this.until = Math.max(this.until, this.next())
  }

  turnOpened(): void {
    if (this.ended) this.until = this.now() + REPORT_TURN_MS
  }

  turnResult(): void {
    if (this.ended) this.until = this.next()
  }

  /** A `session_state_changed`. A state this does not know is no news. */
  sessionState(state: unknown): void {
    if (state !== 'idle' && state !== 'running' && state !== 'requires_action') return
    this.running = state !== 'idle'
    if (this.running) this.turnOpened()
    // an agent may have ended just as the CLI went idle: its turn still has the time to open
    else this.until = Math.min(this.until, this.next())
  }

  /** The child is gone, and its reports with it. */
  reset(): void {
    this.ended = false
    this.running = undefined
    this.until = Number.NEGATIVE_INFINITY
  }

  holds(): boolean {
    return this.now() < this.until
  }

  private next(): number {
    return this.now() + (this.running ? REPORT_TURN_MS : REPORT_OPEN_MS)
  }
}
