// Owner frames the Mac never took: the report before the sweep deletes them, and the day-6 warning.
// Handlers of the Hub class (hub.ts), which forwards to them. Dispatch and the first trust checks (session, pairing,
// schema) are in hub-app-conn.ts and hub-app-frames.ts; some handlers here run their own device, seen-id, step-up
// or card-state checks, so read both when auditing trust.
import { goneThreadNotes, type MessageT, NATIVE_ACT_TYPE, nativeReplyMessageId, newId } from '@talos-app/protocol'
import type { RichPushInput } from '../services.ts'
import { decidedAgainSince, decidedCard } from './card-decisions.ts'
import { needsYouRefused } from './card-reminder.ts'
import type { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import { BridgeFeatures, problemHeld } from './features.ts'
import type { Hub, HubDeps } from './hub.ts'
import { errName, nativeReplyText, noteThread } from './hub-helpers.ts'
import { forgetTook } from './push-took.ts'
import type { StoredFrame } from './store.ts'
import { DAY_MS, mkFrame } from './util.ts'

/** What the undelivered handlers use of Hub, and nothing else. Hub builds it in its constructor. */
export type UndeliveredCtx = {
  d: HubDeps
  fanOut(frame: Record<string, unknown>, onlyDeviceId?: string, except?: string): void
  stampForApps(frame: Record<string, unknown>): StoredFrame
  cfg(): NonNullable<ReturnType<Hub['agentConfig']>> | typeof DEFAULT_AGENT_CONFIG
  threads(): ReadonlyArray<{ id: string }>
  notify(intent: Parameters<HubDeps['push']['notify']>[0], rich?: RichPushInput): void
  clearQueuedTimer(msgId: string): void
  bridgeIsTwoStage(): boolean
  nativeApproveCard(body: unknown): string | undefined
  putCardBackToPending(cardId: string, reason: string, deferred?: Array<() => void>): void
  decisionCard(type: string, f: Record<string, unknown>): string | undefined
  cardDecidedOnMac(type: string, f: Record<string, unknown>): boolean
  cardJudged(cardId: string, notTaken?: boolean, deferred?: Array<() => void>): void
}

/** Days a bug report has been held for a newer Mac before the owner's thread gets its one line. */
export const HELD_PROBLEM_LINE_DAYS = 5
export const HELD_PROBLEMS_TEXT =
  'Bug reports are waiting for a newer Talos on your computer. Update Talos there and they will arrive.'
const HELD_PROBLEMS_KEY = 'held_problems_told'

/**
 * Sweeps (hourly) a frame whose not_delivered report will not write is kept for, a day past the buffer window. After that
 * the sweep deletes it and an error is logged: the report is lost, but so is a message that outlived its retention.
 */
export const NOT_DELIVERED_MAX_TRIES = 24

/**
 * The two day-6 warnings, each with its own episode, so neither can use up or hold back the other: frames the Mac never took
 * (it must wake), and messages it left here until their device is paired with it (receipt `waiting`: it is awake, #2223).
 */
const DEAD_MAC = {
  template: 'messages_waiting',
  warned: 'dead_mac_warned',
  tries: 'dead_mac_warn_tries',
  next: 'dead_mac_warn_next',
} as const
const PAIRING = {
  template: 'pairing_waiting',
  warned: 'pairing_warned',
  tries: 'pairing_warn_tries',
  next: 'pairing_warn_next',
} as const
type Day6Warning = typeof DEAD_MAC | typeof PAIRING
const DEAD_MAC_MAX_TRIES = 24
/** After the nth refused warning, wait 1h, 2h, 4h, 8h, then 8h at a time: a push the provider took but that timed out here is not sent 24 times. */
const deadMacBackoffMs = (tries: number) => Math.min(2 ** (tries - 1), 8) * 3_600_000
/** Per store, the day-6 warnings on their way: a sweep that finds one does not start it a second time. */
const warnInFlight = new WeakMap<object, Set<string>>()

/**
 * The id of the message an owner frame carries, as the apps and its receipts know it ('' when the frame names none);
 * undefined for a frame with no message row (a card decision, a settings change).
 */
export function ownerMessageId(
  ctx: Pick<UndeliveredCtx, 'nativeApproveCard'>,
  type: string,
  f: Record<string, unknown>,
): string | undefined {
  const nativeReply = type === NATIVE_ACT_TYPE && ctx.nativeApproveCard(f.body) === undefined
  if (type !== 'message' && type !== 'voice_note' && type !== 'share.item' && !nativeReply) return undefined
  // a share's owner row (via 'share') was stored under the same id as the message inside the share.item frame
  if (type === 'share.item') return String((f.message as { id?: unknown } | undefined)?.id ?? '')
  return nativeReply ? nativeReplyMessageId(String(f.id ?? '')) : String(f.client_msg_id ?? '')
}

/**
 * True when the Mac's receipts say the agent got the message: the bridge sends `delivered` only after the hand-over, and its
 * `consumed` ack after that. A socket that drops in between loses the ack, not the message (#1609).
 */
function agentGotIt(ctx: UndeliveredCtx, msgId: string): boolean {
  try {
    const receipt = ctx.d.store.getMeta(msgId).receipt
    return receipt === 'delivered' || receipt === 'seen'
  } catch {
    return false // a meta row that no longer opens proves nothing; it must not stop the reports after it
  }
}

/** True when the Mac left this message here until its device is paired with it. A meta row that no longer opens is not taken to say so. */
function waitsForPair(ctx: UndeliveredCtx, msgId: string): boolean {
  try {
    return ctx.d.store.getMeta(msgId).receipt === 'waiting'
  } catch {
    return false
  }
}

/** Failed reports counted per frame in memory, for a store whose counter row cannot be written. */
const failedReports = new WeakMap<object, Map<string, number>>()

export const undeliveredFrames = {
  /** The card an owner frame decides (a `card.resolve`, or an Approve tapped on a notification), if it decides one. */
  decisionCard(this: UndeliveredCtx, type: string, f: Record<string, unknown>): string | undefined {
    return decidedCard(type, f)
  },

  /** True for a card decision whose card the Mac did decide (its card.update carried the resolution): not lost. */
  cardDecidedOnMac(this: UndeliveredCtx, type: string, f: Record<string, unknown>): boolean {
    const cardId = this.decisionCard(type, f)
    if (!cardId) return false
    try {
      return Boolean(this.d.store.getCard(cardId)?.resolution)
    } catch {
      return false // a card row that no longer opens is undecided; it must not stop the reports after it
    }
  },

  /**
   * Owner frames the Mac has not passed to the agent (never taken, or taken and not confirmed), found just before the sweep
   * deletes them (the outbox row and the stored frame go together at the end of the buffer window). A message or voice
   * note gets a `not_delivered` receipt, kept in message meta so `ready` and history still carry it; a card decision or a
   * settings change has no row to put a receipt on, so it gets a plain system row, unless the Mac did decide that card or the
   * owner has decided it again since (that newer decision is the one that counts, and has its own report).
   * A row that would go into a thread deleted meanwhile goes to the default thread, and a message gets one there too, with its
   * words: its own row and receipt are where nobody can look.
   * A message whose receipts already say the agent got it keeps them and is not reported.
   * Once per frame (`nd:` id), so a crash between the report and the sweep repeats nothing.
   */
  reportUndelivered(this: UndeliveredCtx): string[] {
    const store = this.d.store
    const failed: string[] = []
    for (const row of store.undeliveredOwnerDue(this.d.env.BUFFER_DAYS * DAY_MS, this.bridgeIsTwoStage())) {
      // What goes out to the apps waits until the frame's writes have committed: a write that fails must leave nothing said.
      const after: Array<() => void> = []
      try {
        if (store.seen(`nd:${row.frame_id}`) !== undefined) continue
        const report = store.db.transaction((): boolean => {
          const f = row.body as Record<string, unknown>
          const msgId = ownerMessageId(this, row.type, f)
          const place = noteThread(row.thread_id, this.threads(), this.cfg().default_thread)
          const days = this.d.env.BUFFER_DAYS
          const kept = `${days} ${days === 1 ? 'day' : 'days'}`
          const say = (text: string) => {
            const message: MessageT = {
              id: newId('m'),
              thread_id: place.threadId,
              author: 'system',
              kind: 'text',
              text,
              format: 'plain',
              attachments: [],
              via: 'app',
              created_at: new Date(this.d.clock.now()).toISOString(),
            }
            const stored = this.stampForApps(
              mkFrame(this.d.clock, 'message.stored', { client_msg_id: message.id, message }),
            )
            after.push(() => this.fanOut(stored))
          }
          if (msgId !== undefined) {
            if (!msgId) return false
            if (!agentGotIt(this, msgId)) {
              store.setReceipt(msgId, 'not_delivered', row.thread_id ?? undefined)
              after.push(() => {
                this.clearQueuedTimer(msgId)
                this.fanOut(mkFrame(this.d.clock, 'receipt', { message_id: msgId, state: 'not_delivered' }))
              })
              if (place.gone) {
                const what = row.taken
                  ? `A message reached your Mac but never got to your agent, and the relay has dropped it after ${kept}.`
                  : `A message never reached your Mac, and the relay has dropped it after ${kept}.`
                // a share's words are in the message inside its frame
                const shared =
                  row.type === 'share.item' ? (f.message as Record<string, unknown> | undefined) : undefined
                const lost = row.type === NATIVE_ACT_TYPE ? { text: nativeReplyText(f.body) } : (shared ?? f)
                for (const text of goneThreadNotes(what, lost)) say(text)
              }
            }
          } else if (!this.cardDecidedOnMac(row.type, f) && !decidedAgainSince(store, f)) {
            const decides = this.decisionCard(row.type, f)
            if (decides) {
              // A tap that never got through, in the app or on a notification, did nothing on the Mac: the card is still pending
              // there, so it is here too. Left resolved, the sweep right after this would delete the card the note says to decide again.
              this.putCardBackToPending(decides, 'resolve_rejected', after)
              this.cardJudged(decides, true, after) // the answer decided nothing: the mark it ended is back
            }
            const what =
              row.type === 'card.resolve' || decides
                ? row.taken
                  ? `Your decision on a card reached your Mac but never got to your agent, and the relay has dropped it after ${kept}. The card may need deciding again.`
                  : `Your decision on a card never reached your Mac, and the relay has dropped it after ${kept}. The card may need deciding again.`
                : `A settings change never reached your Mac, and the relay has dropped it after ${kept}. Check Settings and make the change again.`
            say(what)
          }
          store.db.prepare('delete from core_dedup where key = ?').run(`ndtry:${row.frame_id}`) // the counter has done its job: this try worked
          store.remember(`nd:${row.frame_id}`, 0) // last: the mark and the reports stand or fall together
          return true
        })
        if (!report()) continue
        failedReports.get(store)?.delete(row.frame_id)
      } catch (e) {
        // The store would not take the writes (all rolled back): keep the frame through the sweep so the next one can
        // report it, but only NOT_DELIVERED_MAX_TRIES times, so a write that can never succeed does not hold the frame
        // (and its encrypted message) past the buffer for good.
        const tries = undeliveredFrames.countFailedReport.call(this, row.frame_id)
        if (tries >= NOT_DELIVERED_MAX_TRIES) {
          this.d.log.error(
            { err: errName(e), type: row.type, tries },
            'dead-mac report never recorded: frame dropped by the sweep',
          )
          failedReports.get(store)?.delete(row.frame_id)
        } else {
          failed.push(row.frame_id)
          this.d.log.warn({ err: errName(e), tries }, 'dead-mac receipt write failed')
        }
        continue
      }
      for (const run of after) {
        try {
          run()
        } catch (e) {
          this.d.log.warn({ err: errName(e) }, 'dead-mac report: telling the apps failed') // the report itself is committed
        }
      }
    }
    // A frame that left the due list some other way (the Mac took it late) no longer needs its in-memory count.
    const mine = failedReports.get(store)
    if (mine) for (const id of [...mine.keys()]) if (!failed.includes(id)) mine.delete(id)
    return failed
  },

  /**
   * Counts one more failed report of a frame. The count is stored (a restart keeps it) and also held in memory, and the larger of
   * the two is used: a disk too full to write the receipt cannot write the counter either, and the frame must still run out.
   */
  countFailedReport(this: UndeliveredCtx, frameId: string): number {
    const mine = failedReports.get(this.d.store) ?? new Map<string, number>()
    failedReports.set(this.d.store, mine)
    const inMemory = (mine.get(frameId) ?? 0) + 1
    mine.set(frameId, inMemory)
    let stored = 0
    try {
      stored = this.d.store.seen(`ndtry:${frameId}`) ?? 0
    } catch {
      // an unreadable counter counts as none; the memory count still bounds the frame
    }
    const n = Math.max(stored + 1, inMemory)
    mine.set(frameId, n)
    try {
      this.d.store.remember(`ndtry:${frameId}`, n)
    } catch {
      // the counter cannot be written: the larger of stored and memory still decides
    }
    return n
  },

  /**
   * Bug reports held for a newer Mac (features.ts problemHeld): from the day the oldest one is HELD_PROBLEM_LINE_DAYS old, ONE plain
   * line in the owner's default thread, until none is held, then again only for a new episode. The line is a system
   * `message.stored` the relay sends the apps itself, so it shows whatever the Mac understands (an older Mac is the reason).
   */
  warnHeldProblems(this: UndeliveredCtx): void {
    const store = this.d.store
    const features = new BridgeFeatures(store) // what the last hello said, as the hub keeps it (features.ts)
    const held = store.waitingProblems().find((p) => problemHeld(p.frame, (f) => features.has(f)))
    if (!held) {
      if (store.getState(HELD_PROBLEMS_KEY) !== null) store.setState(HELD_PROBLEMS_KEY, '')
      return
    }
    if (store.getState(HELD_PROBLEMS_KEY) === '1') return
    if (this.d.clock.now() - held.created_at < HELD_PROBLEM_LINE_DAYS * DAY_MS) return
    const message: MessageT = {
      id: newId('m'),
      thread_id: this.cfg().default_thread,
      author: 'system',
      kind: 'text',
      text: HELD_PROBLEMS_TEXT,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(this.d.clock.now()).toISOString(),
    }
    // stored first (an app that is away gets it on catch-up), then marked told: a store that fails is tried at the next sweep
    const stored = this.stampForApps(mkFrame(this.d.clock, 'message.stored', { client_msg_id: message.id, message }))
    store.setState(HELD_PROBLEMS_KEY, '1')
    this.fanOut(stored)
  },

  /**
   * D38, day 6 (and first, the held bug reports' day-5 line). One push per episode and kind (DEAD_MAC, PAIRING): from the first sweep that finds such an owner
   * frame six days old and still here, until none of that kind is. The "already warned" flag lives in the store, so a relay restart repeats nothing.
   */
  warnDeadMac(this: UndeliveredCtx): void {
    try {
      undeliveredFrames.warnDeadMacUnguarded.call(this)
    } catch (e) {
      this.d.log.warn({ err: errName(e) }, 'dead-mac warning failed')
    }
  },

  warnDeadMacUnguarded(this: UndeliveredCtx): void {
    undeliveredFrames.warnHeldProblems.call(this)
    const store = this.d.store
    const taken = this.bridgeIsTwoStage()
    const forMac = store.oldestUndeliveredOwner(taken, (type, body) => {
      const f = body as Record<string, unknown>
      const msgId = ownerMessageId(this, type, f)
      if (msgId === undefined) return this.cardDecidedOnMac(type, f) || decidedAgainSince(store, f)
      return agentGotIt(this, msgId) || waitsForPair(this, msgId)
    })
    const forPairing = store.oldestUndeliveredOwner(
      taken,
      (type, body) => {
        const msgId = ownerMessageId(this, type, body as Record<string, unknown>)
        return !msgId || !waitsForPair(this, msgId)
      },
      true, // a row that no longer opens is counted above, once
    )
    undeliveredFrames.warnDay6.call(this, DEAD_MAC, forMac)
    undeliveredFrames.warnDay6.call(this, PAIRING, forPairing)
  },

  /** One kind of day-6 warning; `oldest` is when its oldest frame came, or null when it has none. */
  warnDay6(this: UndeliveredCtx, kind: Day6Warning, oldest: number | null): void {
    const store = this.d.store
    if (oldest === null) {
      for (const key of [kind.warned, kind.tries, kind.next]) if (store.getState(key) !== null) store.setState(key, '')
      return
    }
    if (store.getState(kind.warned) === '1') return
    if (this.d.clock.now() - oldest < (this.d.env.BUFFER_DAYS - 1) * DAY_MS) return
    // Marked warned only once a push was accepted (or the owner's rules held it back): a refused one is tried again at a
    // later sweep, backing off, DEAD_MAC_MAX_TRIES at most, while the Mac can still recover the message.
    const tries = Number(store.getState(kind.tries) ?? '0') || 0
    const inFlight = warnInFlight.get(store) ?? new Set<string>()
    warnInFlight.set(store, inFlight)
    if (tries >= DEAD_MAC_MAX_TRIES || inFlight.has(kind.template)) return
    const now = this.d.clock.now()
    if (now < (Number(store.getState(kind.next) ?? '0') || 0)) return
    store.setState(kind.tries, String(tries + 1))
    store.setState(kind.next, String(now + deadMacBackoffMs(tries + 1)))
    inFlight.add(kind.template)
    if (tries === 0) forgetTook(store, kind.template) // a new episode rings every device again
    const gaveUp = () => {
      if (tries + 1 >= DEAD_MAC_MAX_TRIES)
        this.d.log.warn({ tries: tries + 1, template: kind.template }, 'dead-mac warning: gave up after the last try')
    }
    this.d.push
      .notify({ template: kind.template }, { events: [kind.template] })
      .then((res) => {
        if (!needsYouRefused(res)) store.setState(kind.warned, '1')
        else gaveUp()
      })
      .catch((e) => {
        this.d.log.error({ err: errName(e), template: kind.template }, 'push failed')
        gaveUp()
      })
      .finally(() => inFlight.delete(kind.template))
  },
}
