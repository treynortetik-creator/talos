// Sizes, limits and timings of the socket client, and the errors its queue raises. Nothing here reads state.
/** Re-sign a queued frame once it is this old: the Mac's own limit is 8 days, and this leaves two days to get it there. */
export const RESIGN_AFTER_MS = 6 * 24 * 3600_000
/** A Run (a message with `intent: 'run'`, protocol run.ts) that waited in the queue longer than a day: the tap approved a script for that moment, so it is not sent. */
export class RunStaleError extends Error {
  /** The frame was written to a socket before: the Mac may have it, and may have run it. */
  constructor(readonly written: boolean) {
    super('run stale')
  }
}
/**
 * How long the relay and the Mac remember a message id (about 8 days; this leaves a day to spare). Past it, a message that
 * was written to a socket but never acked cannot be told from one the Mac already has, so it is not sent again on its own.
 */
export const DEDUPE_WINDOW_MS = 7 * 24 * 3600_000

/** Said of a held message that was written to a socket and never acked. */
export const MAYBE_DELIVERED =
  'A message was not sent again on its own: it may already have been delivered, and Talos can no longer check.'

export const SNAPSHOT = 'snapshot'
export const APP_REQUEST_SETTLE_MS = 5_000
export const INBOX_QUEUE = 'inbox-queue'
/** How long after a refused save of the inbox queue the save is tried again (a later change retries at once). */
export const INBOX_SAVE_RETRY_MS = 3000
/** How long a socket that was let go of may still deliver the answer to an inbox change sent on it. */
export const INBOX_ANSWER_GRACE_MS = 2000
export const HISTORY_PAGE = 50
/** How many acked messages the client remembers by frame id, to place a later refusal by the Mac on its row. */
export const ACKED_REFS_MAX = 200
export const REQUEST_TIMEOUT_MS = 12_000
/** The most the relay's `ready.ts` may move the clock we sign with (an hour: a phone further off than that is wrong, not skewed). */
export const MAX_CLOCK_OFFSET_MS = 3600_000
/** How many unread rows are remembered by seq per thread, and for how many threads (socket-state.ts `noteUnreadSeq`). */
export const UNREAD_SEQS_PER_THREAD = 500
export const UNREAD_SEQ_THREADS = 500
/** The relay's upload cap (core/index.ts): bigger files are refused before they are read into memory. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
/** The protocol's cap on one message's text (`frames.ts` message.text, `models.ts` Message.text). */
export const MAX_MESSAGE_CHARS = 32_000
/** The relay closes the socket (1009) on a frame over this; a signed frame past it is never sent (it would loop forever). */
export const MAX_SIGNED_FRAME_BYTES = 256 * 1024
export const utf8 = new TextEncoder()
/** The relay counts bytes on the wire (UTF-8), not UTF-16 units: a CJK character is 1 unit and 3 bytes. */
export function overFrameLimit(frame: string): boolean {
  if (frame.length > MAX_SIGNED_FRAME_BYTES) return true // a unit is at least one byte
  if (frame.length * 3 <= MAX_SIGNED_FRAME_BYTES) return false // and at most three
  return utf8.encode(frame).length > MAX_SIGNED_FRAME_BYTES
}
/**
 * After the page comes back: how long the probe's ping may go unanswered before the socket is called dead. Long, because a
 * replacement costs a reconnect and a slow link (a phone just off the radio's sleep) answers late; a dead socket is found
 * within the same wait by the keepalive anyway.
 */
export const SEND_PROBE_FRESH_MS = 3_000 // a pong this fresh proves the link; any older one is checked when the owner sends
export const WAKE_PROBE_MS = 10_000
/** A reply being written has a gap: its whole text is asked for at most this often. */
export const ASK_WHOLE_MS = 1_000
/** More than this still leaving over HTTPS is a big send, not only the probe's ping and a few small frames. */
export const BIG_SEND_BYTES = 16 * 1024
/**
 * How long a stale 'online' (no new `ready` since the screen opened) is trusted before a missing card or thread is called gone. Longer than
 * the wake probe: a dead socket is only replaced after that, and the replacement's `ready` may still carry it.
 */
export const GONE_GRACE_MS = WAKE_PROBE_MS + 4000
/**
 * Hidden for at least this long, the page coming back opens a second socket beside the probe of the first (a socket that died
 * while the phone slept gives no close event, and its probe takes WAKE_PROBE_MS to say so). A shorter absence, a tab flick,
 * only probes: it must not churn sockets.
 */
export const RESUME_RACE_AFTER_MS = 10_000
/**
 * The candidate is dialled only if the probe's pong has not come back this long after the ping. A healthy socket (a desktop tab
 * switch) answers well inside it and costs nothing more than the ping; a dead one is replaced about 8 s sooner than the probe
 * deadline.
 */
export const RESUME_RACE_GRACE_MS = 1500
/** Away for this long or more, the grace is RESUME_RACE_FAST_MS: a phone that slept a minute has often lost its link. */
export const RESUME_RACE_FAST_AFTER_MS = 60_000
export const RESUME_RACE_FAST_MS = 300
/** How long a config.patch waits for the Mac to apply it after the relay stored it. */
export const CONFIG_APPLY_MS = 20_000

/**
 * Events that mean a person is at the screen. The relay counts a visible client as present for 60 s after its last report.
 * `scroll` is deliberately absent: the timeline sets scrollTop itself on every new row, so a scroll event cannot tell a
 * person from the app and an idle screen would keep muting pushes. Wheel and touch already cover a person scrolling.
 */
export const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel'] as const
/** At most one activity report per this long (well inside the relay's 60 s presence window). */
export const ACTIVITY_REPORT_MS = 15_000
/** A connection must stay up this long before the reconnect backoff starts over from the first step (the bridge's STABLE_MS). */
export const STABLE_MS = 30_000
/** A dial (connecting, or open and waiting for `ready`) is given this long before a trigger may replace it. */
export const DIAL_GIVE_UP_MS = 15_000
/**
 * A dial (connecting, then open and waiting for `ready`) is given up on by the client's own timer after this long: the bridge's
 * HANDSHAKE_TIMEOUT_MS (relay-client.ts), twice the relay's own 10 s limit. Longer than DIAL_GIVE_UP_MS on purpose: a trigger
 * may replace a dial after 15 s, but a slow link (a phone's cold radio, 16 s) that is only slow must still get to connect.
 */
export const HANDSHAKE_GIVE_UP_MS = 20_000
/** With no socket and a retry already scheduled, coming back to the page dials at once at most this often. */
export const EAGER_DIAL_MS = 10_000
/** A timer this late (a hidden tab holds timers back for minutes) still counts a link that answered lately; later is a sleep. */
export const STABLE_LATE_MAX_MS = 10 * 60_000

/**
 * In the hello's features: this build forgives a keepalive timer that fires late, so the relay may ask it for a 5 s ping. Without it
 * the relay asks 25 s. The relay's own copy is KEEPALIVE_LATE_FEATURE (apps/relay/src/core/hub-types.ts); a test on each side pins it.
 */
export const KEEPALIVE_LATE_FEATURE = 'keepalive-late/1'
