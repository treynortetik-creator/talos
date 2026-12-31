// Owner call O2: a card that waits on the owner must not die unseen. About an hour before a card expires, one reminder
// push (`card_expiring`, fixed text, no card title).
//
//  * Only a card that was given at least 2 hours to live: a card made to be short (an app card, `expires_in_s: 600`) is not
//    nagged about.
//  * Once. The "already reminded" flag is `core_state.card_reminded:<card id>`, so a relay restart repeats nothing.
//  * The push goes through `CorePush`, so the master switch, the quiet window and per-thread rules all apply (a thread set
//    to "needs you only" still gets it). Held back by a rule is not "reminded": the next look tries again while the card
//    lives, so a reminder that landed in the quiet window goes out when it ends, if the card still has time.
//  * A card whose expiry falls inside the quiet window gets its reminder BEFORE the window starts, not an hour before expiry
//    (that hour is quiet, so the push would be held and the card would die in the dark). Cards that expire when it is quiet
//    are 7 h 45 of every 24 on the default window, so this is common, not rare.
//  * Timers are the injected clock's, cleared by `stop()` (the runtime calls it), so nothing fires on a closed database.
import { type AgentConfigT, isQuiet, type PushIntent } from '@talos-app/protocol'
import type { Clock, Logger, RichPushInput } from '../services.ts'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import { cardRich } from './hub-helpers.ts'
import type { PushCounts } from './push.ts'
import { cardEvent, forgetTook, pushRetryMs, TOOK_PREFIX } from './push-took.ts'
import type { Store } from './store.ts'

export const REMIND_LEAD_MS = 3_600_000
export const REMIND_MIN_LIFETIME_MS = 7_200_000
export const REMINDER_TICK_MS = 60_000
/** An expiry reminder that no phone took is tried again after 1, 2, 4 and 8 minutes, then this often until the card is over: it has an hour left. */
const REMIND_RETRY_MAX_MS = 10 * 60_000
/** The mark written before a push: the soonest the same push is tried again if the relay stops while it is out. */
const MIN_RETRY_MS = 60_000
const PREFIX = 'card_reminded:'
/** Which devices already took a card's reminder (push-took.ts). */
const reminderEvent = (cardId: string) => `card_expiring:${cardId}`
/**
 * A card's first "Needs you" push that every service refused (a 429 or 5xx, a timeout, an Apple connection being replaced):
 * `<tries so far>:<next try at, ms>`. The reminder tick tries again after 1, 2, 4 and 8 minutes, then hourly while
 * the card is open; a short card (an app card lives 10 minutes) gets no expiry reminder, so this is its only
 * second chance.
 */
const OWED_PREFIX = 'needs_you_owed:'
/** An open card the owner's phone was really told about: its own push was accepted, or the quiet window's summary counted it. */
const PUSHED_PREFIX = 'card_pushed:'

/**
 * Whether a "Needs you" push still owes the owner one: every send was refused, or every phone was (a browser left open on the
 * Mac that took it does not tell the owner on their phone).
 */
export function needsYouRefused(res: PushCounts | null | undefined): boolean {
  return res != null && ((res.sent > 0 && res.ok === 0) || (res.native.sent > 0 && res.native.ok === 0))
}

/** The hub's first "Needs you" push for `cardId` was refused (needsYouRefused): the reminder tick owes the owner another. */
export function markNeedsYouOwed(store: Store, cardId: string, now: number): void {
  store.setState(`${OWED_PREFIX}${cardId}`, `1:${now + pushRetryMs(1)}`)
}
/** The owner was told about this card (see PUSHED_PREFIX). The reminder's tick drops the mark once the card is over. */
export function markCardPushed(store: Store, cardId: string): void {
  store.setState(`${PUSHED_PREFIX}${cardId}`, '1')
}
export function cardPushed(store: Store, cardId: string): boolean {
  return store.getState(`${PUSHED_PREFIX}${cardId}`) !== null
}
/**
 * A late card's first push waits a moment for the Mac (late-cards.ts). Recorded as owed with no try made, so a relay that stops
 * during the wait still sends it; clearNeedsYouOwed ends it when the wait does.
 */
export function markNeedsYouHeld(store: Store, cardId: string, now: number): void {
  store.setState(`${OWED_PREFIX}${cardId}`, `0:${now + pushRetryMs(1)}`)
}
export function clearNeedsYouOwed(store: Store, cardId: string): void {
  store.deleteState(`${OWED_PREFIX}${cardId}`)
}
/** How far before the window starts an early reminder goes out: clear of the boundary and of the one-minute tick. */
const BEFORE_QUIET_MS = 600_000

export type CardReminderDeps = {
  store: Store
  clock: Clock
  log: Logger
  push: {
    notifyCounted(
      intent: PushIntent,
      opts?: { rich?: RichPushInput; events?: readonly string[] },
    ): Promise<PushCounts | null>
  }
  config: () => AgentConfigT | null
}

/**
 * When the reminder for a card that expires at `expires` is due. Normally one hour before. When the expiry itself is inside
 * the quiet window, the last stretch before it is quiet too, so the reminder is due shortly before that window began (found
 * by walking back minute by minute, at most a day). The same when the whole hour before the expiry is quiet (a window that ends
 * exactly at the expiry). Never later than the normal time.
 */
export function reminderDueAt(expires: number, cfg: AgentConfigT): number {
  const normal = expires - REMIND_LEAD_MS
  const step = 60_000
  const at = (t: number) => isQuiet(new Date(t), cfg.quiet_window, cfg.timezone)
  // The normal time is fine when the owner is awake at it or at any moment before the card dies (a window that ends at
  // the very instant of expiry leaves no such moment: the push would be held until the card is gone).
  let awake = false
  for (let t = normal; t < expires && !awake; t += step) awake = !at(t)
  if (awake && !at(expires)) return normal
  for (let i = 1; i <= 24 * 60; i++) {
    const t = expires - i * step
    if (!at(t)) return Math.min(normal, t - BEFORE_QUIET_MS)
  }
  return normal
}

export class CardReminder {
  private timer: unknown = null
  private stopped = true
  private busy = false
  /** Due times already worked out, keyed by what they depend on, so a tick does not walk the window for every card. */
  private dueCache = new Map<string, number>()

  constructor(private d: CardReminderDeps) {}

  start(): void {
    this.stopped = false
    this.arm()
    void this.tick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.d.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private arm(): void {
    if (this.stopped) return
    this.timer = this.d.clock.setTimeout(() => {
      this.arm()
      void this.tick()
    }, REMINDER_TICK_MS)
  }

  /** One look at the open cards. Never throws. */
  async tick(): Promise<void> {
    if (this.busy || this.stopped) return
    this.busy = true
    try {
      await this.scan()
    } catch (e) {
      this.d.log.error({ err: e instanceof Error ? e.name : 'error' }, 'card reminder failed')
    } finally {
      this.busy = false
    }
  }

  private async scan(): Promise<void> {
    const { store, clock } = this.d
    const now = clock.now()
    const cfg = this.d.config() ?? DEFAULT_AGENT_CONFIG
    const cfgKey = `${JSON.stringify(cfg.quiet_window)}|${cfg.timezone}`
    // A flag for a card that is no longer pending is dead weight (decided, superseded, swept).
    const pending = new Set(store.allPendingCards().map((c) => c.id))
    for (const prefix of [
      PREFIX,
      OWED_PREFIX,
      PUSHED_PREFIX,
      TOOK_PREFIX + cardEvent(''),
      TOOK_PREFIX + reminderEvent(''),
    ])
      for (const key of store.stateKeys(prefix)) if (!pending.has(key.slice(prefix.length))) store.deleteState(key)

    if (!pending.size) return
    for (const card of store.openCards(now)) {
      if (this.stopped) return
      const key = `${OWED_PREFIX}${card.id}`
      const flag = store.getState(key)
      if (!flag) continue
      const [tries = 1, at = 0] = flag.split(':').map(Number)
      if (now < at) continue
      // A mark one minute ahead is written BEFORE the push: on a full disk this throws and nothing rings, and the card rings once space is
      // back. A relay that stops between the mark and the push loses nothing and rings nothing twice: the push goes out a minute later.
      // The full backoff is written only when the push was refused.
      store.setState(key, `${tries + 1}:${now + MIN_RETRY_MS}`)
      const res = await this.d.push.notifyCounted(
        { template: 'needs_you', thread_id: card.thread_id, card_id: card.id, expires_at: card.expires_at },
        { rich: cardRich(card), events: [cardEvent(card.id)] }, // rings only the devices that have not had it
      )
      // refused again: later once more, while the card is open; accepted, held back by a rule (the quiet summary covers it) or nobody to
      // send to: no longer owed
      if (needsYouRefused(res)) store.setState(key, `${tries + 1}:${now + pushRetryMs(tries + 1)}`)
      else {
        store.deleteState(key)
        forgetTook(store, cardEvent(card.id))
      }
    }

    for (const card of store.openCards(now)) {
      if (this.stopped) return
      if (card.kind === 'dialog') continue // a question still on the screen does not have an action deadline
      const expires = store.cardExpiresAt(card.id) ?? Date.parse(card.expires_at)
      const created = Date.parse(card.created_at)
      if (!Number.isFinite(expires) || !Number.isFinite(created)) continue
      // the lifetime is the card's own two stamps (both from the Mac's clock); `expires` is the relay-adjusted time and only schedules
      const stamped = Date.parse(card.expires_at)
      if ((Number.isFinite(stamped) ? stamped : expires) - created < REMIND_MIN_LIFETIME_MS) continue
      if (expires - now <= 0) continue
      const cacheKey = `${card.id}|${expires}|${cfgKey}`
      let due = this.dueCache.get(cacheKey)
      if (due === undefined) {
        due = reminderDueAt(expires, cfg)
        if (this.dueCache.size > 500) this.dueCache.clear()
        this.dueCache.set(cacheKey, due)
      }
      if (now < due) continue
      const key = `${PREFIX}${card.id}`
      const flag = store.getState(key)
      if (flag === 'sent') continue
      // refused before: `try:<sends so far>:<next try at, ms>`
      const [, triesText, nextText] = flag?.split(':') ?? []
      const tries = Number(triesText) || 0
      if (now < (Number(nextText) || 0)) continue
      const res = await this.d.push.notifyCounted(
        { template: 'card_expiring', thread_id: card.thread_id, card_id: card.id, expires_at: card.expires_at },
        { events: [reminderEvent(card.id)] }, // a try again rings only the devices that have not had it
      )
      if (res === null) continue // a rule held it back (quiet, master, thread off): look again next time
      if (needsYouRefused(res)) {
        store.setState(key, `try:${tries + 1}:${now + Math.min(pushRetryMs(tries + 1), REMIND_RETRY_MAX_MS)}`)
        continue
      }
      store.setState(key, 'sent')
      forgetTook(store, reminderEvent(card.id))
      if (res.ok > 0) {
        // the phone has just heard of this card: its refused first push is no longer owed
        store.deleteState(`${OWED_PREFIX}${card.id}`)
        forgetTook(store, cardEvent(card.id))
      }
    }
  }
}
