// The interface of the thread-session lifecycle: what a host may ask (submit), what it may see (observe) and how it lets go (detach).
// A host never ticks it, never writes a state, never orders a park before a restart: the module owns the clock and the sequencing.
import type { WorkerStateT, WorkersFileT } from '@talos-app/protocol'

/** What the owner (or a card, a wake, the sign-in) asks of one thread's session. */
export type WorkerIntent =
  | { kind: 'start'; fresh?: boolean }
  | { kind: 'park'; why: 'idle' | 'cap' | 'owner' | 'crash' }
  | { kind: 'restart'; fresh?: boolean }
  | { kind: 'stop' }

/** Why a start is refused outright, before it takes a slot. */
export type StartRefusal = 'unreadable_workers_file' | 'adopting' | 'not_dedicated' | 'no_thread_list'

/**
 * The answer to one `submit`. The same id gets the same answer back and is carried out once. `accepted`: carried out, or already so
 * (the state is the one after). `refused`: not carried out, and why. `unavailable`: the lifecycle cannot take it now.
 */
export type Receipt =
  | { id: string; status: 'accepted'; state: WorkerStateT }
  | { id: string; status: 'refused'; reason: Exclude<StartRefusal, 'no_thread_list'>; state: WorkerStateT }
  | { id: string; status: 'unavailable'; reason: 'detached' | 'paused' | 'no_thread_list' }

/** What the lifecycle says now: exactly what workers.json says, and what the host needs besides. */
export type WorkerSnapshot = {
  /** One per lifecycle (a new engine after a hand-over has a larger one); `seq` counts the snapshots of a generation. */
  generation: number
  seq: number
  at: string
  file: WorkersFileT
  /** The threads whose session waits on the owner, and for what. */
  needsYou: Array<{ thread: string; kind: string }>
  /** Process groups that are this lifecycle's (never another session's): what the takeover check must not count. */
  ownedPgids: number[]
}

/** What asked a session to end: the owner's park or stop, the cap, the idle limit, an update, a restart, or Talos itself ending a silent SDK child that held a waiting message. */
export type WorkerAsked = 'owner' | 'cap' | 'idle' | 'stop' | 'update' | 'restart' | 'steer_silence'

/**
 * Something that happened to a session. Not coalesced: each is told once, in order. `exited`: the pane's process ended
 * (`asked` says what had asked for it, null when nobody had: a crash). `turn_ended`: a session that ran a turn went idle at its
 * prompt (the same look that sets last_turn_at), once per turn. `dropped`: a reader that fell behind the buffer missed `count`.
 * `transcriptPath` is the session's Claude Code transcript in the worker's config folder when it can be found, else null.
 */
export type WorkerEvent =
  | {
      kind: 'exited'
      at: string
      thread: string
      sessionId: string | null
      pid: number
      code: number | null
      signal: number | null
      hostLost: boolean
      asked: WorkerAsked | null
      transcriptPath: string | null
    }
  | { kind: 'turn_ended'; at: string; thread: string; sessionId: string | null; transcriptPath: string | null }
  | { kind: 'dropped'; count: number }

export interface WorkerLifecycle {
  /** The process groups this lifecycle owns now, even when workers.json could not be published. */
  ownedPgids(): number[]
  /** Idempotent by `id`: a retry gets the first answer and no second effect. Resolves once the intent has been carried out. */
  submit(id: string, thread: string, intent: WorkerIntent): Promise<Receipt>
  /** A full snapshot first (once there is one), then each newer one; a slow reader gets the latest, never a backlog. Ends on detach. */
  observe(): AsyncIterable<WorkerSnapshot>
  /**
   * The events, oldest first, from the oldest the buffer still holds (200 by default). A reader that falls further behind than the
   * buffer is told `dropped` with how many it missed, then goes on. Ends on detach, after what it still holds.
   */
  events(): AsyncIterable<WorkerEvent>
  /** Settles what is in flight, stops ticking and lets every session run on (the next supervisor adopts them). */
  detach(): Promise<void>
  /** Does the lifecycle hold this thread now (a session, a pid, or an old session still being looked for)? Another runtime starts only when not. */
  holds(thread: string): boolean
  /** How many panes hold a slot under max_live right now, counted live (the SDK runner counts them with its own sessions). */
  liveCount(): number
}
