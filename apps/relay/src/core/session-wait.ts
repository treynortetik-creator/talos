// A thread's session that has waited on the owner too long gets him one push (the owner's "stuck for hours with nothing
// telling me why", 2026-11-12). The bridge sends what each session waits on in `workers.status` (needs_you {kind, since}); this
// relay keeps the last one, and this watcher looks at it on each new status and once a minute.
//
//  * Due when `since` is SESSION_WAIT_PUSH_MS old, while the Mac's supervisor is reporting (a stale picture never pages him).
//  * Once per wait: `session_waited:<thread>:<since>` in core_state, so a relay restart repeats nothing and a new wait (a new
//    `since`) is a new notice. A key whose wait is over is dropped.
//  * Not for a thread with an open card made since the wait began (or up to 30 s before; Main's own question: 11 min) that the owner was told of: one buzz
//    for one event. A card from before the wait says nothing about it, and one left open for a day would silence every later
//    wait. A card the quiet window held back is about to be told by the summary (quiet-summary.ts): it covers the wait too.
//  * Not for a usage limit that resets within SESSION_WAIT_PUSH_MS: it is about to clear by itself.
//  * Several sessions due in the same look (a usage limit hits them together): ONE push, "3 sessions are waiting on you",
//    and each wait is marked.
//  * Through CorePush: master switch, per-thread rules and the quiet window apply. Held back by a rule is not "sent": the next
//    look tries again, so a wait that is still on when the quiet window ends is told then, and one that ended is not.
//  * Every service or every phone refused: tried again after 1, 2, 4 and 8 minutes, then hourly while the wait is on.
import {
  type AgentConfigT,
  MAC_AWAY_GRACE_MS,
  NEEDS_YOU_USAGE_LIMIT,
  type PushIntent,
  type StatusNeedsYouT,
  type WORKER_NEEDS_YOU_KINDS,
  type WorkersStatusT,
} from '@talos-app/protocol'
import type { Clock, Logger } from '../services.ts'
import { cardPushed, needsYouRefused } from './card-reminder.ts'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import type { PushCounts } from './push.ts'
import { forgetTook, pushRetryMs } from './push-took.ts'
import { readQuietHeld } from './quiet-summary.ts'
import type { Store } from './store.ts'

export const SESSION_WAIT_PUSH_MS = 10 * 60_000
export const SESSION_WAIT_TICK_MS = 60_000
/** How long a push service keeps the push for a phone that is offline (a flight), as for the alerts about the Mac. */
export const PUSH_LIVES_MS = 12 * 60 * 60_000
const PREFIX = 'session_waited:'
/** Main's own wait: a key id no ThreadId can be (they never start with `@`). */
const MAIN_KEY = '@main'
/** How long a wait must be gone from the status before its mark is forgotten. */
const FORGET_MS = 2 * 60_000
/** The Mac looks every second and stamps `since` when it notices, so a wait can begin a little after the card made for it. */
const CARD_BEFORE_WAIT_MS = 30_000
/**
 * Main in a terminal pane is the exception: once the Mac has offered its tool permission or question as a card, it calls Main waiting
 * only when that has stood unanswered for ten minutes (the supervisor's `paneStallAfter`). Only such a card gets this long.
 */
const QUESTION_BEFORE_WAIT_MS = 11 * 60_000
const PANE_QUESTION: (typeof WORKER_NEEDS_YOU_KINDS)[number] = 'an unknown question'

export type SessionWaitDeps = {
  store: Store
  clock: Clock
  log: Logger
  push: { notifyCounted(intent: PushIntent, opts?: { events?: readonly string[] }): Promise<PushCounts | null> }
  config: () => AgentConfigT | null
}

type Waiting = {
  thread: string
  key: string
  tries: number
  needs: StatusNeedsYouT
}

const keyOf = (thread: string, since: string) => `${PREFIX}${thread}:${since}`

export class SessionWait {
  private timer: unknown = null
  private stopped = true
  private running: Promise<void> | null = null
  private again = false
  private status: WorkersStatusT | undefined
  /** The last status before the Mac went away, and when it went (for `latest`). */
  private before: { status: WorkersStatusT; goneAt: number } | undefined
  /** Keys absent from the latest status, and since when (in memory: a relay restart only waits a little longer). */
  private missing = new Map<string, number>()

  constructor(private d: SessionWaitDeps) {}

  start(): void {
    this.stopped = false
    this.arm()
    // one line at start, so a deploy can be checked from the relay's log
    this.d.log.info({ after_ms: SESSION_WAIT_PUSH_MS, tick_ms: SESSION_WAIT_TICK_MS }, 'session wait watcher started')
  }

  /** For /healthz: whether it is watching, and its two times. No thread, wait or count. */
  health(): { running: boolean; after_ms: number; tick_ms: number } {
    return {
      running: !this.stopped && this.timer !== null,
      after_ms: SESSION_WAIT_PUSH_MS,
      tick_ms: SESSION_WAIT_TICK_MS,
    }
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.d.clock.clearTimeout(this.timer)
    this.timer = null
  }

  /** The bridge's latest `workers.status`, or undefined when the Mac went away. Looks at once. */
  update(status: WorkersStatusT | undefined): void {
    if (status) this.before = undefined
    else if (this.status) this.before = { status: this.status, goneAt: this.d.clock.now() }
    this.status = status
    void this.tick()
  }

  /**
   * What each session waits on, for the icon number. A Mac that drops keeps its last status for MAC_AWAY_GRACE_MS, as the app's
   * screens do, or until it sends the next: a push in that gap (a reply over HTTP, one just after the reconnect) would else
   * take a wait off the icon that is still on, and nothing would put it back. The watcher itself never reads the kept one.
   */
  latest(): WorkersStatusT | undefined {
    if (this.status || !this.before) return this.status
    const away = this.d.clock.now() - this.before.goneAt
    return away >= 0 && away < MAC_AWAY_GRACE_MS ? this.before.status : undefined
  }

  private arm(): void {
    if (this.stopped) return
    this.timer = this.d.clock.setTimeout(() => {
      this.arm()
      void this.tick()
    }, SESSION_WAIT_TICK_MS)
  }

  /** One look. Never throws. A look asked for while one runs runs right after it; both callers get the same promise. */
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      try {
        do {
          this.again = false
          await this.scan()
        } while (this.again && !this.stopped)
      } catch (e) {
        this.d.log.error({ err: e instanceof Error ? e.name : 'error' }, 'session wait check failed')
      } finally {
        this.running = null
      }
    })()
    return this.running
  }

  private async scan(): Promise<void> {
    const { store, clock } = this.d
    const now = clock.now()
    // `since` and `resets_at` are the Mac's clock: shifted by the offset its last hello measured, they are on ours (#1614)
    const skew = Number(store.getState('mac_clock_skew_ms') ?? 0) || 0
    const status = this.status
    // The Mac is not reporting: nothing is known to be waiting now, and nothing is forgotten either (it may come back still waiting).
    if (!status || !status.supervisor_online) return
    const cfg = this.d.config() ?? DEFAULT_AGENT_CONFIG
    const live = new Set<string>()
    const due: Waiting[] = []
    /** When the newest open card the owner was told about was made, by thread (the Mac's clock, as `since` is). */
    const carded = new Map<string, number>()
    const asked = new Map<string, number>() // the same, of the cards that are a session's own question
    const open = store.openCards(now)
    const held = open.length > 0 ? readQuietHeld(store).cards : []
    for (const c of open)
      if (cardPushed(store, c.id) || held.includes(c.id))
        for (const m of c.kind === 'dialog' || c.kind === 'permission' ? [carded, asked] : [carded])
          m.set(c.thread_id, Math.max(m.get(c.thread_id) ?? 0, Date.parse(c.created_at) || 0))
    // Main's own wait counts like a thread's: its key is `@main`, and it answers in the default thread (where its push opens)
    const home = cfg.default_thread ?? 'general'
    const waits: Array<{ thread: string; keyId: string; needs: StatusNeedsYouT | undefined }> = [
      ...status.threads.map((t) => ({ thread: t.thread_id, keyId: t.thread_id, needs: t.needs_you })),
      { thread: home, keyId: MAIN_KEY, needs: status.main_needs_you },
    ]
    for (const w of waits) {
      const n = w.needs
      if (!n) continue
      const since = Date.parse(n.since) + skew
      if (!Number.isFinite(since)) continue
      const key = keyOf(w.keyId, n.since)
      live.add(key)
      if (now - since < SESSION_WAIT_PUSH_MS) continue
      const began = Date.parse(n.since)
      if ((carded.get(w.thread) ?? 0) >= began - CARD_BEFORE_WAIT_MS) continue
      const paneQuestion = w.keyId === MAIN_KEY && n.kind === PANE_QUESTION
      if (paneQuestion && (asked.get(w.thread) ?? 0) >= began - QUESTION_BEFORE_WAIT_MS) continue
      // a thread whose notifications are off: the combined push carries no thread, so the rule is applied here
      if (cfg.threads.find((t) => t.id === w.thread)?.notify === 'off') continue
      if (n.kind === NEEDS_YOU_USAGE_LIMIT && n.resets_at) {
        const reset = Date.parse(n.resets_at) + skew
        if (Number.isFinite(reset) && reset > now && reset - now < SESSION_WAIT_PUSH_MS) continue
      }
      const flag = store.getState(key)
      if (flag === 'sent') continue
      // refused before: `try:<sends so far>:<next try at, ms>` (pushRetryMs)
      const [, triesText = '0', nextText = '0'] = flag?.split(':') ?? []
      const tries = Number(triesText) || 0
      if (now < (Number(nextText) || 0)) continue
      due.push({ thread: w.thread, key, tries, needs: n })
    }
    // A wait that is over leaves no key behind (a new wait has a new `since`), but only once it has been gone for FORGET_MS: one
    // look that misses it (the Mac app's status file read between writes, a wake) must not make the same wait a new notice.
    for (const key of store.stateKeys(PREFIX)) {
      if (live.has(key)) {
        this.missing.delete(key)
        continue
      }
      const gone = this.missing.get(key)
      if (gone === undefined) this.missing.set(key, now)
      else if (now - gone >= FORGET_MS) {
        store.deleteState(key)
        forgetTook(store, key)
        this.missing.delete(key)
      }
    }
    if (due.length === 0 || this.stopped) return

    const one = due.length === 1 ? due[0] : undefined
    // Kept by the push services at most PUSH_LIVES_MS, or until a usage limit resets, if sooner; one push for several waits lives as long
    // as the longest of them. It is marked sent once Apple has it, so a shorter life would mean that a phone without signal never hears.
    // Nothing takes it back when the wait ends first: a newer push of its thread replaces it, and the opened app clears it. (One for several waits stays until it is swiped away.)
    const lives = due.map((w) => {
      const reset = w.needs.resets_at ? Date.parse(w.needs.resets_at) + skew : Number.NaN
      return Number.isFinite(reset) && reset > now ? Math.min(now + PUSH_LIVES_MS, reset) : now + PUSH_LIVES_MS
    })
    const expires_at = new Date(Math.max(...lives)).toISOString()
    const intent: PushIntent = one
      ? { template: 'session_waiting', thread_id: one.thread, expires_at }
      : { template: 'session_waiting', count: due.length, expires_at }
    // Fixed text only: a sealed copy reaches a phone for reply and card pushes, not for this kind.
    const res = await this.d.push.notifyCounted(intent, { events: due.map((w) => w.key) })
    if (res === null) return // a rule held it back (quiet, master, thread off): look again next time
    const refused = needsYouRefused(res) // also when only a browser took it: it does not tell the owner on their phone
    for (const w of due) {
      // tried again for as long as the wait is on; it rings only the devices that have not had it
      store.setState(w.key, refused ? `try:${w.tries + 1}:${now + pushRetryMs(w.tries + 1)}` : 'sent')
      if (!refused) forgetTook(store, w.key)
    }
  }
}
