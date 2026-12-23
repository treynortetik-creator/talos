// What the owner reads when a thread session's agent stopped to ask him something or got stuck (router/stop-watch.ts), in ONE place.
// A refusal or an API error keeps its own card and words (session-error-words.ts). Fixed phrases only: nothing from the transcript's
// text is ever put in a line. `agent` is the thread's name, as the app shows it. The "Open terminal" button's label is the app's own.
/** A window as the owner reads it: "2 hours", "30 minutes", "6 days" (from 2 days). */
const windowWords = (ms: number): string => {
  const [n, unit] =
    ms >= 2 * 86_400_000
      ? [Math.round(ms / 86_400_000), 'day']
      : ms >= 3_600_000
        ? [Math.round(ms / 3_600_000), 'hour']
        : [Math.round(ms / 60_000), 'minute']
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

/** A plan usage limit a turn ran into: the rejected `rate_limit_event`'s reset (epoch seconds) and kind, when the stream carried one. */
export type UsageLimitHit = { resetsAt?: number; type?: string }

const LIMIT_KIND: Record<string, string> = {
  five_hour: 'the 5-hour',
  seven_day: 'the weekly',
  seven_day_opus: 'the weekly Opus',
  seven_day_sonnet: 'the weekly Sonnet',
}

/** The usage limit a `rate_limit_event` message reports, when it is a rejected one with no extra usage to carry on: reset time and kind are numbers and a fixed name, never text. */
export function limitFromEvent(m: { type?: unknown; rate_limit_info?: unknown }): UsageLimitHit | undefined {
  if (m.type !== 'rate_limit_event') return undefined
  const i = (m.rate_limit_info ?? {}) as {
    status?: unknown
    resetsAt?: unknown
    rateLimitType?: unknown
    overageStatus?: unknown
  }
  if (i.status !== 'rejected' || i.overageStatus === 'allowed') return undefined
  return {
    ...(typeof i.resetsAt === 'number' && Number.isFinite(i.resetsAt) ? { resetsAt: i.resetsAt } : {}),
    ...(typeof i.rateLimitType === 'string' ? { type: i.rateLimitType } : {}),
  }
}

/**
 * The usage limit to remember after a message: a rejected event sets it; an event that is not rejected for the same limit (or any, when the
 * remembered one has no kind) clears it; a hit whose reset has passed is dropped. The CLI sends the event only on the first message of a limit.
 */
export function rememberLimit(
  prev: UsageLimitHit | undefined,
  m: { type?: unknown; rate_limit_info?: unknown },
  nowMs: number,
): UsageLimitHit | undefined {
  const live = prev && (prev.resetsAt === undefined || prev.resetsAt * 1000 > nowMs) ? prev : undefined
  if (m.type !== 'rate_limit_event') return live
  const hit = limitFromEvent(m)
  if (hit) return hit
  const i = (m.rate_limit_info ?? {}) as { status?: unknown; rateLimitType?: unknown; overageStatus?: unknown }
  const sameLimit = !live?.type || typeof i.rateLimitType !== 'string' || i.rateLimitType === live.type
  const cleared = i.status === 'rejected' ? i.overageStatus === 'allowed' : true // rejected but extra usage allowed: not a limit
  return sameLimit && cleared ? undefined : live
}

/** The hit a result may name: this turn's own, else the remembered one (still unexpired) when the result's own words say usage limit. */
export function hitForResult(
  result: { result?: unknown; errors?: unknown },
  turnHit: UsageLimitHit | undefined,
  remembered: UsageLimitHit | undefined,
  nowMs: number,
): UsageLimitHit | undefined {
  if (turnHit) return turnHit
  if (!remembered || (remembered.resetsAt !== undefined && remembered.resetsAt * 1000 <= nowMs)) return undefined
  return isUsageLimit(result, undefined) ? remembered : undefined
}

/** Whether a success-shaped 429 result is the plan's usage limit, not a short pause: a rejected event was seen, or Claude's own words say so. */
export function isUsageLimit(result: { result?: unknown; errors?: unknown }, hit: UsageLimitHit | undefined): boolean {
  if (hit) return true
  const texts = [result.result, ...(Array.isArray(result.errors) ? result.errors : [])]
  return texts.some((t) => typeof t === 'string' && /hit your (?:\w+ )?limit|usage limit/i.test(t))
}

/** The reset as the owner's clock reads it: "at 10 pm", "at 6:30 am", and with the weekday when it is not today or within 12 hours ("on Tue at 10 pm"). */
export function resetClock(resetsAtSec: number, nowMs: number, zone?: string): string | undefined {
  const at = resetsAtSec * 1000
  if (!Number.isFinite(at)) return undefined
  try {
    const tz = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    const part = (ms: number, o: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat('en-US', { timeZone: tz, ...o }).format(ms)
    const time = part(at, { hour: 'numeric', minute: '2-digit' })
      .replace(':00', '')
      .replace(/\s?([AP])M/, (_, c: string) => ` ${c.toLowerCase()}m`)
    const sameDay = part(at, { dateStyle: 'short' }) === part(nowMs, { dateStyle: 'short' })
    return sameDay || at - nowMs < 12 * 3_600_000 ? `at ${time}` : `on ${part(at, { weekday: 'short' })} at ${time}`
  } catch {
    return undefined
  }
}

/** "the 5-hour limit is reached. It resets at 10 pm, in about 4 hours." Fixed words and numbers only; the time is in the owner's zone. */
export function usageLimitWords(hit: UsageLimitHit | undefined, nowMs: number, zone?: string): string {
  const kind = (hit?.type && LIMIT_KIND[hit.type]) || "your plan's usage"
  const left = hit?.resetsAt !== undefined ? hit.resetsAt * 1000 - nowMs : Number.NaN
  const clock = hit?.resetsAt !== undefined && left > 0 ? resetClock(hit.resetsAt, nowMs, zone) : undefined
  const when =
    Number.isFinite(left) && left > 0
      ? `It resets ${clock ? `${clock}, ` : ''}in about ${windowWords(left)}.`
      : 'It resets later.'
  return `${kind} limit is reached. ${when} Sending a message before then will fail the same way.`
}

export const STOP_LINE = {
  /** An open AskUserQuestion that no card on the phone shows (tool-prompt cards off): it waits at the terminal. */
  ask: (agent: string) => `${agent} is asking you something at its terminal. Open it to answer.`,
  /** The reply ended on a question. */
  text: (agent: string) =>
    `${agent} stopped to ask you something. Answer in this thread, or open its terminal if the question isn't here.`,
  /** The same call again and again. */
  repeat: (agent: string, count: number) =>
    `${agent} looks stuck: it ran the same step with the same result ${count} times in a row. Open its terminal to check on it.`,
  /** A step with no result for the window of its kind (stop-reason.ts): 2 hours for a subagent, else 30 minutes. */
  tool: (agent: string, windowMs = 30 * 60_000) =>
    `${agent} looks stuck: one step has had no result for over ${windowWords(windowMs)}. Open its terminal to check on it.`,
  /** The session ended in the middle of a step. */
  toolExited: (agent: string) =>
    `${agent}'s session ended in the middle of a step. Send your message again to carry on.`,
  /** A step finished and nothing came after it. */
  noReplyTool: (agent: string) =>
    `${agent} looks stuck: a step finished, but nothing has happened since for over 30 minutes. Open its terminal to check on it.`,
  /** A background task finished and the agent did not go on (the notice is not a message of yours). */
  noReplyNotice: (agent: string) =>
    `${agent} looks stuck: a background task finished, but it has not carried on for over 30 minutes. Open its terminal to check on it.`,
  /** A reply that stopped partway while the pane kept drawing. */
  noReplyStream: (agent: string) =>
    `${agent} looks stuck: it stopped partway through a reply and nothing has happened for over 30 minutes. Open its terminal to check on it.`,
  /** The session ended after a background task finished, before the agent went on. */
  noReplyNoticeExited: (agent: string) =>
    `${agent}'s session ended before it carried on after a background task finished. Send a message to have it carry on.`,
  /** Your message arrived and no answer started. */
  noReplyPrompt: (agent: string) =>
    `${agent} looks stuck: it has not answered your last message for over 30 minutes. Open its terminal to check on it.`,
  /** The session ended before it answered (after a step, or after your message). */
  noReplyExited: (agent: string) => `${agent}'s session ended before it answered. Send your message again to carry on.`,
  /** The reply was cut off partway. */
  cut: (agent: string) =>
    `${agent} stopped partway through its reply. Send "go on" to have it carry on, or open its terminal.`,
} as const

/**
 * The card beside a stop line (session-error-cards.ts `raiseStop`), made only when its buttons can work: the session is not busy,
 * or it exited, or the reply was cut. A live stall gets the line alone (a busy session refuses Clear session and Retry). A question
 * gets no card at all: the owner answers in the thread, and a card's first button would drop the conversation. Buttons are Clear
 * session and Retry or Dismiss (session-error-words.ts); "Open terminal" stays on the line, because a card has two buttons only.
 * A cut has no Retry: it would redo the whole turn, and the line already says to send "go on". Fixed phrases only, as above.
 */
export const STOP_CARD = {
  title: (agent: string, kind: 'stuck' | 'cut') =>
    kind === 'cut' ? `${agent} stopped partway` : `${agent} looks stuck`,
  summary: {
    stuck: 'The agent stopped partway through its work.',
    cut: 'The agent stopped partway through its reply.',
  },
  body: {
    stuck: 'Retry sends your last message again. Clear session starts a fresh conversation; the old one is kept.',
    stuckNoMessage: 'Clear session starts a fresh conversation; the old one is kept.',
    cut: 'Send "go on" in this thread to have it carry on. Clear session starts a fresh conversation instead; the old one is kept.',
  },
} as const

/**
 * The main session's stop line (router/main-stop.ts). A question (only an open AskUserQuestion), a repeat and a stalled step use STOP_LINE above with `MAIN_AGENT` as
 * the name. A refusal or an API error has no card for Main, so its line says what happened. Fixed phrases only. Signed out has no line.
 */
export const MAIN_AGENT = 'The main agent'
export const MAIN_ERROR_LINE = {
  usage: (hit: UsageLimitHit | undefined, nowMs: number, zone?: string) =>
    `${MAIN_AGENT} stopped: ${usageLimitWords(hit, nowMs, zone)}`,
  refusal: `${MAIN_AGENT} stopped: Claude's safety filter refused its last reply. Asking again will usually stop the same way. Open its terminal to look.`,
  too_big: `${MAIN_AGENT} stopped: the conversation or a file in it is too big for Claude to take. Open its terminal to start fresh.`,
  servers: `${MAIN_AGENT} stopped: Claude's servers had a problem. That is usually temporary. Send it a message here to carry on, or open its terminal.`,
  rate: `${MAIN_AGENT} stopped: Claude wants a short pause. Send it a message in a minute to try again.`,
  other: (what: string) =>
    what === 'unknown'
      ? `${MAIN_AGENT} stopped: its last request failed. Open its terminal to check on it.`
      : `${MAIN_AGENT} stopped: its last request failed (${what}). Open its terminal to check on it.`,
} as const

/**
 * The same lines for a Main that runs on the SDK: on a Mac it has no terminal to open, so none of them names one. A conversation Claude
 * cannot take (too big, or an image it cannot read) can fail again on every message, so its way out is /clear, typed in the message box.
 */
const NEW_CONVERSATION = 'Type /clear here to start a new conversation.'
export const MAIN_SDK_ERROR_LINE = {
  usage: MAIN_ERROR_LINE.usage,
  refusal: `${MAIN_AGENT} stopped: Claude's safety filter refused its last reply. Asking again will usually stop the same way. Send a different message here to carry on.`,
  too_big: `${MAIN_AGENT} stopped: the conversation or a file in it is too big for Claude to take. ${NEW_CONVERSATION}`,
  image: `${MAIN_AGENT} stopped: it could not read an image in the conversation. ${NEW_CONVERSATION}`,
  servers: `${MAIN_AGENT} stopped: Claude's servers had a problem. That is usually temporary. Send it a message here to carry on.`,
  rate: MAIN_ERROR_LINE.rate,
  other: (what: string) =>
    `${MAIN_AGENT} stopped: its last request failed${what === 'unknown' ? '' : ` (${what})`}. Send it a message here to try again.`,
} as const
