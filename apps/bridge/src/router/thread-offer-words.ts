// Everything the owner reads about a message a thread's own session did not take (router/thread-offers.ts), in ONE place. The words
// are PROVISIONAL (the owner may change them): change them here and nowhere else. Nothing from a message is put in a line here except
// through the card's own fields, which show the owner's own first words.
import type { ErrorCodeT } from '@talos-app/protocol'
import { clipUnits, QUEUED_AFTER_NAME, QUEUED_START, THREAD_TERMINAL_UNAVAILABLE } from '@talos-app/protocol'
import { REASON_TEXT } from './reasons.ts'

/** The buttons. A card for a thread that can never answer (switched off, an attachment it cannot be given) offers Drop it instead of Keep waiting. */
export const BUTTONS = { take: 'Have Main take it', keep: 'Keep waiting', drop: 'Drop it' } as const

/**
 * Why the thread did not answer, as the offer stores it: `deadline` (and its three variants for a session that was alive), `switched_off`,
 * `files`, `code:<ErrorCodeT>` (the router's own reason for a session that failed, is gone, or would not be started), `folder:<path>`
 * (its session did not start: that folder was not there), or `start:<why>` (it did not start for another reason: start-why.ts's sentence).
 */
export type OfferReason =
  | 'deadline'
  | 'deadline_busy'
  | 'deadline_waiting'
  | 'deadline_refused'
  | 'switched_off'
  | 'no_tmux'
  | 'files'
  | `code:${string}`
  | `folder:${string}`
  | `start:${string}`

export const codeReason = (code: ErrorCodeT): OfferReason => `code:${code}`

export const folderReason = (path: string): OfferReason => `folder:${path}`
const missingFolder = (reason: string): string | undefined =>
  reason.startsWith('folder:') ? reason.slice('folder:'.length) : undefined

export const startReason = (why: string): OfferReason => `start:${why}`
const notStarted = (reason: string): string | undefined =>
  reason.startsWith('start:') ? reason.slice('start:'.length) : undefined

/** The reason as bridge.log may have it: codes only, never the folder's path. */
export const logReason = (reason: string): string =>
  missingFolder(reason) !== undefined ? 'folder_missing' : notStarted(reason) !== undefined ? 'start_failed' : reason

/** What the card's body and the plain line add for a start that failed: which folder is missing or why else, and what to do. Not in the title, which is cut at 120. */
const startHelp = (reason: string): string => {
  const why = notStarted(reason)
  if (why !== undefined) return ` ${why} What you sent goes out then.`
  const path = missingFolder(reason)
  return path === undefined
    ? ''
    : ` Its folder, ${path}, isn't there or can't be opened. Put it back (or connect its drive), or choose another folder in the thread's settings. Then send a message to start it again.`
}

/** The router's reason code behind a stored reason (what Main's note says), `worker_unavailable` when it was not one. */
export function errorCodeOf(reason: string): ErrorCodeT {
  return reason.startsWith('code:') ? (reason.slice(5) as ErrorCodeT) : 'worker_unavailable'
}

/** A reason after which waiting can never work: the card offers Drop it, not Keep waiting. */
export const waitingCannotWork = (reason: string): boolean => reason === 'switched_off' || reason === 'files'

/** The plain reason, finishing the card's first sentence (in brackets). */
export function reasonWords(reason: string): string {
  switch (reason) {
    case 'deadline':
      return "it didn't pick up your message in time"
    case 'deadline_busy':
      return 'it was busy'
    case 'deadline_waiting':
      return 'it was waiting for you'
    case 'deadline_refused':
      return "it couldn't take messages"
    case 'switched_off':
      return 'this thread is switched off'
    case 'no_tmux':
      return THREAD_TERMINAL_UNAVAILABLE
    case 'files':
      return "your attachment couldn't be given to it"
    default: {
      if (missingFolder(reason) !== undefined) return 'its folder is missing'
      if (notStarted(reason) !== undefined) return "it didn't start"
      const code = errorCodeOf(reason)
      if (code === 'worker_unavailable') return "its session isn't running"
      if (code === 'usage_governor') return 'plan limits are close'
      return REASON_TEXT[code] ?? "its session didn't take it"
    }
  }
}

/** The first sentence for a message; the app knows the queued one again and takes it away once the answer is there. It stays queued only where waiting can work: a switched-off thread or a lost attachment never gets it. */
const notReached = (name: string, reason: string): string =>
  waitingCannotWork(reason)
    ? `Your message can't reach ${name} (${reasonWords(reason)}).`
    : `${QUEUED_START}${name}${QUEUED_AFTER_NAME}${reasonWords(reason)}).`

/** At most 120 characters: a long thread name is shortened, so the reason at the end is never cut. */
export const title = (name: string, reason: string, cardTap: boolean): string => {
  const words = (shown: string) =>
    cardTap ? `${shown} can't take your answer right now (${reasonWords(reason)})` : notReached(shown, reason)
  const over = words(name).length - 120
  const shown = over > 0 ? `${clipUnits(name, Math.max(1, name.length - over - 1)).trimEnd()}…` : name
  return clipUnits(words(shown), 120)
}

export const SUMMARY = (n: number, cardTap: boolean): string =>
  cardTap ? 'Your answer on a card is waiting.' : n === 1 ? 'Your message is waiting.' : `${n} messages are waiting.`

/** What a card adds when the thread's screen is the cause (`deadline_refused`: Talos cannot type into it): why, and that Restart fixes it. */
const screenWords = (name: string, reason: string): string =>
  reason === 'deadline_refused'
    ? ` ${name} is stuck. Restarting it usually helps and keeps the conversation: open ${name} and tap Restart.`
    : ''

export const BODY = {
  message: (name: string, n: number, canWait: boolean, reason: string): string =>
    `${n === 1 ? 'Your message is' : `Your ${n} messages are`} waiting in ${name}.${screenWords(name, reason)} Main can take ${n === 1 ? 'it' : 'them'} instead.${canWait ? ' Or keep waiting for the thread.' : ''}${startHelp(reason)}`,
  cardTap: (name: string, reason: string): string =>
    `Your answer on a card is waiting for ${name}.${screenWords(name, reason)} Main can be told what you chose, or you can drop it.${startHelp(reason)}`,
} as const

/** Where the messages of a card ended up when it closes: `n` of them, and the thread that read them or that they wait for now. */
export type Outcome =
  | { what: 'taken' | 'resent' | 'dropped' | 'too_old' | 'gone'; n: number }
  | { what: 'answered' | 'waiting'; n: number; name: string }

/** One message of a card, or several that all ended the same way. */
function oneOutcome(o: Outcome): string {
  const one = o.n === 1
  switch (o.what) {
    case 'taken':
      return RESULT.taking(o.n)
    case 'answered':
      return RESULT.answered(o.name)
    case 'resent':
      return one ? 'It was sent again.' : 'They were sent again.'
    case 'waiting':
      return `${one ? 'It is' : 'They are'} now waiting for ${o.name}'s own session.`
    case 'dropped':
      return RESULT.dropped
    case 'too_old':
      return RESULT.tooOld
    case 'gone':
      return one ? RESULT.gone : 'They are no longer waiting.'
  }
}

/** One part of a card whose messages ended in different ways, with its count. */
function partOutcome(o: Outcome): string {
  const were = `${o.n} ${o.n === 1 ? 'was' : 'were'}`
  const are = `${o.n} ${o.n === 1 ? 'is' : 'are'}`
  switch (o.what) {
    case 'taken':
      return `Main is taking ${o.n}.`
    case 'answered':
      return `${o.name} answered ${o.n}.`
    case 'resent':
      return `${were} sent again.`
    case 'waiting':
      return `${are} now waiting for ${o.name}'s own session.`
    case 'dropped':
      return `${were} dropped.`
    case 'too_old':
      return `${o.n} waited a day, so ${o.n === 1 ? 'it was' : 'they were'} dropped.`
    case 'gone':
      return `${are} no longer waiting.`
  }
}

/** What a card says when its messages have all left it: what became of each, never "Answered" for one nobody read. */
export function outcome(parts: readonly Outcome[]): string {
  const [a, b] = parts
  if (!a) return RESULT.gone
  if (!b) return oneOutcome(a)
  if (parts.length === 2 && a.what === 'taken' && b.what === 'answered') return RESULT.mixed(a.n, b.name)
  return parts.map(partOutcome).join(' ')
}

/** What the card says after a tap. */
export const RESULT = {
  taking: (n: number): string => (n === 1 ? 'Main is taking it.' : `Main is taking ${n} messages.`),
  answered: (name: string): string => `Answered by ${name}.`,
  /** Some were answered by the thread first and some went to Main. */
  mixed: (taken: number, name: string): string =>
    `Main is taking ${taken === 1 ? 'one' : taken}. The thread (${name}) answered the rest.`,
  keep: (name: string): string => `Waiting for ${name}.`,
  dropped: 'Dropped.',
  /** Keep waiting or Drop it on messages whose take (from the thread's line) had already begun. */
  alreadyTaking: (n: number): string => (n === 1 ? 'Main is already taking it.' : 'Main is already taking them.'),
  /** The hand-over to Main failed; Talos tries again by itself. */
  notYet: (n: number): string =>
    n === 1
      ? 'Talos could not hand it to Main yet. It will try again.'
      : `Talos could not hand ${n} messages to Main yet. It will try again.`,
  gone: 'It is no longer waiting.',
  /** A tap on the thread's line named a list that is not the waiting list any more. */
  listChanged: 'The list of waiting messages changed. Look at it again, then try again.',
  failed: (why: string): string => `Talos could not do that: ${why}.`,
  notFromHere: 'Open the card in the app to answer it.',
  tooOld: 'It waited a day, so it was dropped. Nothing ran.',
} as const

/** The system row after the owner asked Main to take it (replaces "didn't pick this up, Main answered"). */
export const TAKEN_NOTICE = 'Main is taking it, as you asked.'

/** The system row when handing waiting messages to Main failed (said once; Talos tries again by itself). */
export const handOverFailed = (n: number): string =>
  `Talos could not hand the waiting ${n === 1 ? 'message' : `${n} messages`} to Main. It will try again.`

/** The system row when Talos gave up recording the hand-over to Main (the message stays; the next start repeats it). */
export const handOverGivenUp =
  'Talos could not hand a waiting message to Main and has stopped trying. It is kept, and Talos tries again at the next start.'

/** The plain line when the card cannot be shown: never silent. */
export const plainLine = (name: string, reason: string, cardTap = false): string =>
  `${
    cardTap
      ? `${name} can't take your answer right now (${reasonWords(reason)}). Your answer on a card is waiting.`
      : notReached(name, reason)
  }${screenWords(name, reason)}${startHelp(reason)}`
