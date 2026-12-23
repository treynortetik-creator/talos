// Small pure helpers of the hub files: which thread a frame belongs to, whether it counts as unread, what a card push
// may show.
import { actCertAppOnly, type CardT, cardNotice, SECRET_WORDING } from '@talos-app/protocol'
import type { Clock, Logger, RichPushInput } from '../services.ts'
import { type AppConn, PRESENCE_WINDOW_MS } from './hub-types.ts'

export function errName(e: unknown): string {
  return e instanceof Error ? e.name : 'error'
}

/** Per logger (one per relay): the error class of the last failed resend pass, so a failure that repeats logs once. */
const resendFailing = new WeakMap<object, string>()

/**
 * One pass of the outbox resend loop, returning the outbox depth that picks the next delay. A pass that throws (a store
 * error, a send that fails) is reported as "frames waiting", so the caller re-arms whatever happens: the outbox is never
 * left without a resend until the next restart. The loop runs every second, so a failure is logged once per error class
 * until a pass succeeds, and that recovery is logged once.
 */
export function resendPass(
  log: Pick<Logger, 'error' | 'info'>,
  pass: () => void,
  store: { outboxDepth(): number },
): number {
  try {
    pass()
    const depth = store.outboxDepth()
    if (resendFailing.delete(log)) log.info({}, 'outbox resend recovered')
    return depth
  } catch (e) {
    const err = errName(e)
    if (resendFailing.get(log) !== err) log.error({ err }, 'outbox resend pass failed')
    resendFailing.set(log, err)
    return 1
  }
}

/** The thread a frame belongs to, for history, unread counts and error routing. */
export function threadOf(frame: Record<string, unknown>): string | undefined {
  const get = (o: unknown, k: string) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined)
  const candidates = [
    frame.thread_id,
    get(frame.message, 'thread_id'),
    get(frame.card, 'thread_id'),
    get(frame.thread, 'id'),
    get(frame.event, 'thread'),
    get(frame.item, 'thread'),
  ]
  return candidates.find((c): c is string => typeof c === 'string')
}

/** The words of a reply typed in a notification (the tap's signed body), or undefined for any other tap. */
export function nativeReplyText(body: unknown): string | undefined {
  try {
    const act = JSON.parse(String(body)) as { a?: unknown; text?: unknown } | null
    return act?.a === 'reply' && typeof act.text === 'string' ? act.text : undefined
  } catch {
    return undefined
  }
}

/**
 * Where a system row about a frame of `threadId` goes: that thread, or the default one when the frame names none or the thread was
 * deleted meanwhile (`gone`). A row in a deleted thread is on no screen.
 */
export function noteThread(
  threadId: string | null | undefined,
  threads: ReadonlyArray<{ id: string }>,
  defaultThread: string,
): { threadId: string; gone: boolean } {
  if (!threadId) return { threadId: defaultThread, gone: false }
  const gone = !threads.some((t) => t.id === threadId)
  return { threadId: gone ? defaultThread : threadId, gone }
}

/**
 * What a card push may show: the words `cardNotice` builds from the card. Its id and hash ride along so the phone can
 * offer Approve with its act-device key, which covers every kind and risk. `risk` rides along only when the text IS the
 * whole card: it is what lets the older notification key offer its own low-risk Approve. A card a notification cannot
 * approve (`actCertAppOnly`) gets its words and no id.
 */
export function cardRich(card: CardT): RichPushInput {
  // a private card (secret-card.ts): the notification says nothing of what is asked, and offers no button
  if (card.kind === 'secret') return { text: SECRET_WORDING.notificationTitle }
  const n = cardNotice(card)
  return {
    text: n.text,
    ...(n.complete
      ? { card: { id: card.id, risk: card.risk, payload_hash: card.payload_hash } }
      : !actCertAppOnly(card)
        ? { card: { id: card.id, payload_hash: card.payload_hash } }
        : {}),
    // A permission card not shown whole (a note it has no room for, a long call, a repeated id) is delivered with Open.
    // A phone with an act-device key adds Approve from the sealed id, except on a repeated id, which has none.
    ...(card.kind === 'permission' && !n.complete ? { openOnly: true } : {}),
  }
}

export function countsUnread(frame: Record<string, unknown>): boolean {
  const msg = frame.message as { author?: string; via?: string } | undefined
  const author = msg?.author
  if (frame.type === 'reply') return !frame.silent
  // A share is an owner-authored row the owner has not seen yet: it counts as unread (Inbox badge).
  if (frame.type === 'message.stored') return msg?.via === 'share' || (author !== undefined && author !== 'owner')
  return frame.type === 'inbox.item'
}

/** Runs every hook; one that throws is logged and the rest still run. */
export function runHooks(
  hooks: ReadonlyArray<() => void>,
  log: { error(o: object, m: string): void },
  msg: string,
): void {
  for (const fn of hooks) {
    try {
      fn()
    } catch (e) {
      log.error({ err: errName(e) }, msg)
    }
  }
}

/**
 * The hub's own timers (handshake deadlines, the read limiter's waits, the schedule hold poll, a key-rotation close), so
 * stop() can clear every one still pending. Each leaves the set when it fires or is cancelled: the set holds only live
 * timers and does not grow with every socket the relay has ever seen.
 */
export class HubTimers {
  private live = new Set<unknown>()
  constructor(private clock: Pick<Clock, 'setTimeout' | 'clearTimeout'>) {}

  later(fn: () => void, ms: number): unknown {
    const h = this.clock.setTimeout(() => {
      this.live.delete(h)
      fn()
    }, ms)
    this.live.add(h)
    return h
  }

  cancel(h: unknown): void {
    if (h === null || h === undefined) return
    this.live.delete(h)
    this.clock.clearTimeout(h)
  }

  clearAll(): void {
    for (const h of this.live) this.clock.clearTimeout(h)
    this.live.clear()
  }

  /** How many are pending (a test seam). */
  get size(): number {
    return this.live.size
  }
}

/**
 * Someone is at a screen right now: an authed socket that is visible AND showed activity within the presence window
 * (PRESENCE_WINDOW_MS). A tab left open on a Mac, or a screen left on with nobody there, stops muting pushes once the
 * window passes. An older app that never reports activity counts for at most one window after its last visibility frame.
 */
export function someoneAtScreen(apps: Iterable<AppConn>, now: number, window = PRESENCE_WINDOW_MS): boolean {
  for (const a of apps) if (a.authed && !a.limited && a.visible && now - a.activeAt < window) return true
  return false
}
