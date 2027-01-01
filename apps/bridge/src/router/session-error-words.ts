// Everything the owner reads about a thread session that stopped on an API error or a refusal (router/session-error-*.ts), in ONE
// place. The words are PROVISIONAL (the owner may change them): change them here and nowhere else. Every line is built from the
// fixed phrases below; nothing from the transcript's own text is ever put in one.
import { say } from '../owner-words.ts'

/** What went wrong, in the bridge's own kinds (session-error-watch.ts `classify`). `auth` has no card: it gets a plain line. */
export type ErrorKind = 'refusal' | 'too_big' | 'servers' | 'rate' | 'auth' | 'other'
/** Why a refusal happened, from the fixed list of categories Claude Code names (anything else is `other`). */
export type RefusalReason = 'biology' | 'cybersecurity' | 'other'
/** For the `other` kind: a fixed word for what failed. */
export type OtherWhat = 'billing' | 'model not found' | 'reply too long' | 'unknown'

/** The two buttons. */
export const BUTTONS = { retry: 'Retry', clear: 'Start fresh' } as const
/** The one button a card without a message to send again has next to Start fresh. */
export const DISMISS_BUTTON = 'Dismiss'

/**
 * The card for a turn that a crash or a restart cut, where Talos can't tell how far its last step got, or it was cut again
 * (sdk-thread/rerun.ts `askWhy` gives the word for why).
 */
export const GO_ON = {
  button: 'Go on',
  title: (name: string) => `${name} was cut off`,
  /** The card's first line: which work it is, in the first words of the owner's own message. */
  summary: (asked: string | undefined) => (asked ? `You asked: “${asked}”` : 'Its work is unfinished.'),
  /** How the message starts that a tap on Go on sends: not what the owner asked for. */
  tapped: 'Go on. (The owner tapped "Go on".',
  what: (name: string, why: string | undefined): string => {
    switch (why) {
      case 'command':
        return `${name} was cut off while it ran a command, and Talos can't tell whether that finished.`
      case 'helper':
        return `${name} was cut off while a helper worked for it, and Talos can't tell how far that got.`
      case 'answer':
        return `${name} was cut off while it sent you an answer, and Talos can't tell whether that was sent.`
      case 'sent':
        return `${name} was cut off after it sent you an answer, so some of its work may be unfinished.`
      case 'unsent':
        return `${name} was cut off before its answer to you was sent.`
      case 'ok_command':
        return `${name} was waiting for your OK for a command when Talos restarted.`
      case 'ok_step':
        return `${name} was waiting for your OK when Talos restarted.`
      case 'question':
        return `${name} was waiting for your answer when Talos restarted.`
      case 'twice':
        return `${name} was cut off twice, so its work is unfinished.`
      case 'old':
        return `${name} was cut off more than a day ago, so its work is unfinished.`
      case 'start':
        return `${name} was cut off and could not start again, so its work is unfinished.`
      default:
        return `${name} was cut off in the middle of its work, and Talos can't tell whether its last step finished.`
    }
  },
  looksFirst: 'With Go on it looks first at what is already done, and then carries on.',
  done: 'It goes on.',
  already: 'It was already told to go on.',
} as const

/** The card's title: `<thread name> stopped: <what>`. */
export const TITLE_WHAT: Record<Exclude<ErrorKind, 'auth'>, string> = {
  refusal: 'safety filter',
  too_big: 'too big',
  servers: 'servers',
  rate: 'rate limit',
  other: 'request failed',
}
export const title = (name: string, kind: Exclude<ErrorKind, 'auth'>): string => `${name} stopped: ${TITLE_WHAT[kind]}`

/** The card's one-line summary. */
export const SUMMARY = 'The agent couldn’t finish your request.'

/** The card body, by kind. */
export const BODY = {
  refusal: (_why: RefusalReason) =>
    'Claude declined that request. Send a different message here. If that is declined too, start fresh; the old conversation is kept.',
  too_big:
    'This conversation or a file is too large. Start fresh with a shorter message or a smaller file. The old conversation is kept.',
  servers: "Claude's servers had a problem. Try again in a minute.",
  rate: 'Claude wants a short pause. Try again in a minute.',
  other: (what: OtherWhat) =>
    ({
      billing: 'There’s a billing problem. Check your Claude account’s billing settings.',
      'model not found': 'This model isn’t available. Choose another model for this thread.',
      'reply too long': 'The reply was too long. Ask for a shorter answer.',
      unknown: 'The request failed. Check what the agent finished before trying again.',
    })[what],
} as const

/** Signed out: no card, one plain line (the supervisor's own sign-in path does the rest). */
export const AUTH_LINE = () =>
  say({
    mac: 'Your agent can’t access Claude. Sign in to Claude on your Mac, then send your message again.',
    linux: 'Claude is signed out for this thread. Sign in to Claude on your computer, then send your message again.',
    windows: 'Claude is signed out for this thread. Sign in to Claude on your PC, then send your message again.',
  })

/** Shown on a card whose first button sends the message again. */
export const RETRY_WARNING =
  'Sending it again repeats the whole request, including anything the agent had already done.'

/** What the card says after a tap. */
export const RESULT = {
  cleared: 'Started a fresh conversation. The old one is kept. Your last message was not sent again.',
  retried: 'Sent your last message again.',
  failed: (reason: string) =>
    `Talos could not do that because ${reason}. Check the latest messages before trying again.`,
  dismissed: 'Left as it is.',
  notFromHere: 'Open the card in the app to answer it.',
  /** The thread's session changed since the card was made: the card is old. */
  stale: 'This conversation changed. Check the latest messages before trying again.',
  /** The thread went on after the failure this card is about. */
  movedOn: 'The agent has moved on. Check its latest reply.',
  gone: "Talos no longer holds that message, so it can't be sent again. Send it again yourself.",
  already: 'It was already sent again.',
  /** The original was already taken by the main session (its time to wait passed): nothing is sent again. */
  mainAnswered: 'The main session already answered it.',
  /** Retry when the thread's own session cannot take a message now (stopping, failed, a start the usage limits block, no longer its own). */
  notRunning: "the thread's session isn't running right now",
  /** The router gave the message to the main session after all. */
  sentToMain: 'Sent to the main session instead.',
  busy: 'The agent is busy. Wait for it to finish before trying again.',
} as const

/** Line put before the message when it is sent again (main-resend.ts `redelivered`). */
export const RETRY_REDELIVERED_PREFIX =
  "(Talos sent this again because the last turn stopped on an error. If you already did part of it, don't do it twice.)"

/** The plain line posted when a card cannot be shown: never silent. */
export const plainLine = (name: string, kind: Exclude<ErrorKind, 'auth'>, body: string): string =>
  `${title(name, kind)}. ${body}`
