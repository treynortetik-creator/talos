// The Lock Screen box (#1713): one iPhone Live Activity that follows the threads. The Mac says what each thread is doing
// (`follow.state`, protocol follow.ts); this decides, per phone that turned the box on, whether to start it, change it or end it, and
// pushes it to Apple as a Live Activity push (push-apns.ts `sendActivity`).
//
//   - Never an alert, so never a sound. The rules of the bell stay the bell's: nothing STARTS in the quiet window or with the master
//     switch off, a thread whose own setting is Off is not in the box, one set to "needs you" shows only when it waits.
//   - Starts (push-to-start token, so Talos can be closed) when any thread waits on the owner, or an agent has worked FOLLOW_WORKING_MIN_MS
//     while nobody is at a screen. Updates and ends go to the token of the box that is showing. A box that never reported its token
//     is not started twice within START_AGAIN_MS.
//   - Names: only inside a seal made for that phone's own key (the same grant its notifications use; push-rich.ts `sealPush`, kind
//     FOLLOW_SEAL_KIND). Every thread shows its name, unless "Show thread names" is Never. Apple sees an opaque row reference (the one
//     notifications already use), a state code and the seals. No grant, or a name the setting hides: the row carries no seal and reads "A thread".
//   - Honest about silence: with no report from the Mac for FOLLOW_STALE_MS every row says "No news" (and Apple's stale date says the
//     same if this relay dies too); after three times that the box ends. Done and Stopped leave FOLLOW_DONE_MS after the relay first heard them.
//   - Never logs a name, a token, a key or a thread id: counts and Apple's short reason code only.
import { createHash, randomBytes } from 'node:crypto'
import {
  type AgentConfigT,
  asFollowState,
  clipUtf8,
  FOLLOW_ATTRIBUTES_TYPE,
  FOLLOW_DONE_MS,
  FOLLOW_MAX_ROWS,
  FOLLOW_SEAL_KIND,
  FOLLOW_STALE_MS,
  FOLLOW_START_ALERT,
  FOLLOW_TICKET_MAX_MS,
  FOLLOW_WORKING_MIN_MS,
  type FollowContentStateT,
  type FollowShownState,
  type FollowStateT,
  grantScopes,
  isQuiet,
  NativeGrant,
  rankFollowRows,
  type SealEnvelopeT,
  sealPush,
} from '@talos-app/protocol'
import type { Clock, CryptoService, Logger } from '../services.ts'
import { DEFAULT_AGENT_CONFIG } from './default-config.ts'
import {
  doneFollowEnding,
  type FollowDevice,
  followDeviceLive,
  keepEndingTicket,
  listFollowDevices,
  listFollowEnding,
  markFollowSent,
  noteFollowBoxGone,
  noteFollowStartFailed,
  setFollowSwiped,
  storeFollowTicket,
  takeFollowBoxes,
} from './follow-store.ts'
import type { ApnsSender } from './push-apns.ts'
import type { Store } from './store.ts'

export const FOLLOW_TICK_MS = 60_000

/** The name a row shows: every thread's, also with "Main threads" (that choice is about notifications); with "Never" none. */
function boxName(threadId: string, cfg: AgentConfigT): string {
  if (cfg.notifications.show_thread_names === 'none') return ''
  return clipUtf8(cfg.threads.find((t) => t.id === threadId)?.name ?? '', 60)
}
/** Without a change, a showing box is pushed again this often (a bit under the Mac's heartbeat) to move Apple's stale date. */
export const FOLLOW_REFRESH_MS = 210_000
const START_AGAIN_MS = 10 * 60_000
/** How long Apple is asked to hold an end for a phone that is offline, and how long a box that could not be ended is still tried for. */
export const FOLLOW_END_TTL_S = 12 * 3600

export type FollowDeps = {
  db: Store['db']
  crypto: CryptoService
  clock: Clock
  log: Logger
  store: Pick<Store, 'nativeGrant' | 'pushRef' | 'allStatuses' | 'threadForPushRef'>
  apns: ApnsSender | null
  config: () => AgentConfigT | null
  /** Someone is at a screen right now (the hub's presence). */
  atScreen: () => boolean
  /** The Mac is connected to this relay now (default: yes). */
  macOnline?: () => boolean
}

type Seen = { state: FollowStateT; thread: string; first: number }
/** `state` is what the box says ("No news" when the picture is stale); `real` is what the thread is in, which a swipe must remember. */
type ViewRow = { thread: string; state: FollowShownState; real: FollowStateT; first: number }
/** `heard`: the Mac has spoken since this relay started. `bootWindow`/`orphan`: it has not, and for how long (see `view`). */
type View = {
  rows: ViewRow[]
  stale: boolean
  heard: boolean
  bootWindow: boolean
  orphan: boolean
  /** Threads whose state is not known (the Mac dropped off while they worked): a swipe on them is kept until their state is heard again. */
  unknown: ReadonlySet<string>
}

export class FollowEngine {
  private latest: { rows: Seen[]; at: number } | null = null
  /** When the relay first heard each (thread, state): the age of a row, on this clock (the Mac's clock may be off). */
  private firstHeard = new Map<string, number>()
  private timer: unknown = null
  private stopped = true
  private running: Promise<void> | null = null
  private again = false
  private readonly bootedAt: number
  /** Threads the Mac has no session row for (Main, General) that the chat's own status says are working now, and when each began. */
  private statusWorking = new Map<string, number>()
  /** ...and those that stopped working in the last FOLLOW_DONE_MS, and when. */
  private statusDone = new Map<string, number>()
  /** Threads that were working when the Mac dropped off: the chat's status is reset to idle then, which is no end, so they read "No news". */
  private tainted = new Set<string>()
  private statusLost = new Map<string, number>()
  /** ...and until their state is heard again, not only for FOLLOW_DONE_MS: a swipe on such a thread must outlive the "No news" row. */
  private lostKept = new Set<string>()
  /** Start pushes Apple did not answer, per phone: for which rows, and how many times (in memory: a restart starts the count again). */
  private unanswered = new Map<string, { sig: string; n: number }>()

  constructor(private readonly d: FollowDeps) {
    this.bootedAt = d.clock.now()
  }

  start(): void {
    this.stopped = false
    this.arm()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) this.d.clock.clearTimeout(this.timer)
    this.timer = null
  }

  private arm(): void {
    if (this.stopped) return
    this.timer = this.d.clock.setTimeout(() => {
      this.kick()
      this.arm()
    }, FOLLOW_TICK_MS)
  }

  /** The Mac's picture (`follow.state`). Rows with a state this build does not know are dropped, one by one. */
  onState(rows: ReadonlyArray<{ thread_id: string; state: unknown }>): void {
    const now = this.d.clock.now()
    const next: Seen[] = []
    const keys = new Set<string>()
    for (const r of rows) {
      const state = asFollowState(r.state)
      if (!state) continue
      const key = `${r.thread_id}|${state}`
      keys.add(key)
      if (!this.firstHeard.has(key)) this.firstHeard.set(key, now)
      next.push({ state, thread: r.thread_id, first: this.firstHeard.get(key) ?? now })
    }
    for (const k of [...this.firstHeard.keys()]) if (!keys.has(k)) this.firstHeard.delete(k)
    this.latest = { rows: next, at: now }
    this.kick()
  }

  /** The threads that wait and work by the Mac's last picture; none once it is too old to believe. */
  threadsNow(): { waits: string[]; working: string[] } {
    const l = this.latest
    const rows = l && this.d.clock.now() - l.at <= FOLLOW_STALE_MS ? l.rows : []
    const of = (state: FollowStateT) => rows.filter((r) => r.state === state).map((r) => r.thread)
    return { waits: of('waits'), working: of('working') }
  }

  /** A phone's tokens changed: look again now. */
  kick(): void {
    if (this.running) {
      this.again = true
      return
    }
    this.running = this.pass()
      .catch(() => this.d.log.error({ via: 'activity' }, 'lock screen pass failed'))
      .finally(() => {
        this.running = null
        if (this.again && !this.stopped) {
          this.again = false
          this.kick()
        }
      })
  }

  /** Settles when the pass running now (and the one queued behind it) is done. For tests. */
  async idle(): Promise<void> {
    while (this.running) await this.running
  }

  /**
   * The rows to show. The Mac's rows come from `follow.state`; a thread it has no row for (Main, General: threads without a session of their
   * own) shows Working from the same status the chat's "Talos is working" line reads (`core_status`), and Done for FOLLOW_DONE_MS after.
   * With no word from the Mac since this relay started: for the first FOLLOW_STALE_MS nothing is judged (`bootWindow`, a showing box is left
   * alone), then a showing box says "No news" on the rows it had (`orphan`), and after three times that it ends.
   */
  private view(cfg: AgentConfigT, now: number): View {
    const latest = this.latest
    const silent = latest ? now - latest.at : now - this.bootedAt
    const heard = latest !== null
    // Silence matters only for a report that claimed something: the Mac sends no heartbeat for an empty list, and an empty list says
    // nothing that can go stale (what Main is doing comes from the chat status, which the Mac dropping off resets: `macGone`).
    const claims = (latest?.rows.length ?? 0) > 0
    if (heard && !claims) {
      /* nothing claimed: not silent */
    } else if (silent > FOLLOW_STALE_MS * 3)
      return { rows: [], stale: true, heard, bootWindow: false, orphan: false, unknown: this.lostKept }
    const stale = heard && claims && silent > FOLLOW_STALE_MS
    const own = new Set((latest?.rows ?? []).map((r) => r.thread))
    const seen: Seen[] = [...(latest?.rows ?? [])]
    const working = new Set<string>()
    for (const s of this.d.store.allStatuses())
      if (s.state === 'working' && !own.has(s.thread_id)) working.add(s.thread_id)
    for (const t of working) {
      if (!this.statusWorking.has(t)) this.statusWorking.set(t, now)
      this.statusDone.delete(t)
    }
    for (const [t] of [...this.statusWorking]) {
      if (working.has(t)) continue
      this.statusWorking.delete(t)
      // only a real end is Done; the Mac dropping off resets the status too, and then the row says "No news"
      if (this.tainted.delete(t)) {
        this.statusLost.set(t, now)
        this.lostKept.add(t)
      } else this.statusDone.set(t, now)
    }
    for (const t of working) {
      this.statusLost.delete(t)
      this.lostKept.delete(t)
    }
    for (const t of own) this.lostKept.delete(t)
    // seen working again with the Mac connected: what its status says can be believed again, so the real end reads Done
    if (this.d.macOnline?.() ?? true) for (const t of working) this.tainted.delete(t)
    for (const [t, at] of [...this.statusLost]) if (now - at >= FOLLOW_DONE_MS) this.statusLost.delete(t)
    for (const [t, at] of [...this.statusDone]) if (now - at >= FOLLOW_DONE_MS) this.statusDone.delete(t)
    for (const [t, first] of this.statusWorking) seen.push({ state: 'working', thread: t, first })
    for (const [t, first] of this.statusDone) seen.push({ state: 'done', thread: t, first })
    const lost = new Set(this.statusLost.keys())
    for (const [t, first] of this.statusLost) seen.push({ state: 'working', thread: t, first })
    const kept: Array<{ thread: string; state: FollowStateT; first: number; since: string }> = []
    for (const r of seen) {
      if ((r.state === 'done' || r.state === 'stopped') && now - r.first >= FOLLOW_DONE_MS) continue
      const rule = cfg.threads.find((t) => t.id === r.thread)?.notify
      if (rule === 'off' || (rule === 'needs_you' && r.state !== 'waits')) continue
      kept.push({ thread: r.thread, state: r.state, first: r.first, since: new Date(r.first).toISOString() })
    }
    // ranked by what each row really is; a silent Mac then shows every row as "No news", in that order
    const rows: ViewRow[] = rankFollowRows(kept).map((r) => ({
      thread: r.thread,
      state: stale || lost.has(r.thread) ? 'nonews' : r.state,
      real: r.state,
      first: r.first,
    }))
    const quietStart = !heard && silent <= FOLLOW_STALE_MS
    return { rows, stale, heard, bootWindow: quietStart, orphan: !heard && !quietStart, unknown: this.lostKept }
  }

  /** The Mac dropped off the relay: what the chat status says Main is doing is no longer known. */
  macGone(): void {
    for (const t of this.statusWorking.keys()) this.tainted.add(t)
  }

  /** What a phone's box showed last, as rows saying "No news" (the thread behind each reference is the relay's own record). */
  private rowsFromShown(shown: string[]): ViewRow[] {
    const out: ViewRow[] = []
    for (const item of shown) {
      const [ref, was] = item.split('|')
      const thread = this.d.store.threadForPushRef(ref ?? '')
      const real = asFollowState(was)
      if (thread) out.push({ thread, state: 'nonews', real: real ?? 'working', first: this.d.clock.now() })
    }
    return out
  }

  /**
   * Sign-out, switch off, removed phone: the phone's rows go and the token of a box that may be showing moves, in one step, to a list of
   * boxes still to end (`core_follow_ending`: only the sealed token, no phone, no name). The end is then sent. It does not need the phone: an
   * end Apple does not take (offline, a timeout) stays on that list and is tried again every minute, until Apple takes it, says the box
   * is gone, or 12 hours have passed. Never throws. No `deviceId`: every phone.
   */
  async endAndForget(deviceId?: string): Promise<void> {
    const ctx = { db: this.d.db, crypto: this.d.crypto, clock: this.d.clock }
    try {
      try {
        takeFollowBoxes(ctx, deviceId ?? 'all')
      } catch {
        // rows that cannot be moved are deleted all the same: no pass may find them again
        if (deviceId !== undefined)
          this.d.db.prepare('delete from core_follow_activity where device_id = ?').run(deviceId)
        else this.d.db.prepare('delete from core_follow_activity').run()
      }
      await this.sendEnds()
    } catch {
      this.d.log.error({ via: 'activity' }, 'lock screen end failed') // called with `void`: nothing may escape
    }
  }

  private endsRunning: Promise<void> | null = null
  /** Sends the end for each box on the list. One at a time: a second call waits for the one running. */
  private async sendEnds(): Promise<void> {
    while (this.endsRunning) await this.endsRunning
    this.endsRunning = this.sendEndsNow().finally(() => {
      this.endsRunning = null
    })
    return this.endsRunning
  }

  private async sendEndsNow(): Promise<void> {
    const send = this.d.apns?.sendActivity?.bind(this.d.apns)
    const ctx = { db: this.d.db, crypto: this.d.crypto, clock: this.d.clock }
    let todo: ReturnType<typeof listFollowEnding> = []
    try {
      todo = listFollowEnding(ctx) // also forgets what has run out, with or without an Apple key
    } catch {
      return
    }
    if (!send) return
    const ts = Math.floor(this.d.clock.now() / 1000)
    for (const box of todo) {
      const empty: FollowContentStateT = { v: 1, rows: [], more: 0 }
      const r = await send(
        { token: box.token, env: box.env },
        { timestamp: ts, event: 'end', 'content-state': empty, 'dismissal-date': ts },
        { ttlS: FOLLOW_END_TTL_S },
      ).catch(() => ({ ok: false, gone: false, reason: undefined as string | undefined }))
      this.noteResult('end', r)
      // BadDeviceToken is final too: that token will never be taken, so it is not tried for 12 hours
      if (r.ok || r.gone || r.reason === 'BadDeviceToken') doneFollowEnding(ctx, box.id)
    }
  }

  private async pass(): Promise<void> {
    const { apns } = this.d
    const ctx = { db: this.d.db, crypto: this.d.crypto, clock: this.d.clock }
    // a phone removed some way that did not end its box (a crash between, a path not known): its box is taken off here, then every end waiting is tried
    try {
      takeFollowBoxes(ctx, 'gone')
    } catch {
      this.d.log.error({ via: 'activity' }, 'lock screen sweep failed')
    }
    await this.sendEnds()
    if (!apns?.sendActivity) return
    let unreadable = 0
    const devices = listFollowDevices(ctx, () => void unreadable++)
    if (unreadable > 0) this.d.log.error({ unreadable, via: 'activity' }, 'lock screen rows unreadable')
    if (devices.length === 0) return
    const cfg = this.d.config() ?? DEFAULT_AGENT_CONFIG
    const now = this.d.clock.now()
    const view = this.view(cfg, now)
    const quiet = !cfg.notifications.master || isQuiet(new Date(now), cfg.quiet_window, cfg.timezone)
    const atScreen = this.d.atScreen()
    for (const dev of devices) await this.one(dev, view, cfg, now, { quiet, atScreen })
  }

  private async one(
    dev: FollowDevice,
    view: View,
    cfg: AgentConfigT,
    now: number,
    rules: { quiet: boolean; atScreen: boolean },
  ): Promise<void> {
    const send = this.d.apns?.sendActivity?.bind(this.d.apns)
    if (!send) return
    const ts = Math.floor(now / 1000)
    let rows = view.rows
    if (rows.length === 0 && dev.activityToken && dev.shown && !view.heard) {
      // this relay has not heard from the Mac since it started: a box that is showing is left alone for a while, then says "No news"
      if (view.bootWindow) return
      if (view.orphan) rows = this.rowsFromShown(dev.shown)
    }
    const top = rows.slice(0, FOLLOW_MAX_ROWS)
    const more = Math.max(0, rows.length - top.length)
    const refs = top.map((r) => this.d.store.pushRef(r.thread))
    // whether each row carries its name (a seal) is part of the key: "Show thread names" or the grant changing must change the box at once
    const named = top.map((r) => this.namedFor(dev.deviceId, r.thread, cfg))
    const key = createHash('sha256')
      .update(JSON.stringify([top.map((r, i) => [refs[i], r.state, named[i]]), more]))
      .digest('hex')
    // what a swipe remembers is what each thread really is, not the "No news" the box may say while the Mac is silent
    const shownNow = top.map((r, i) => `${refs[i]}|${r.real}`)
    // a swipe silences only what is still true: a row that is no longer in the state it was swiped in is new again. While the picture is
    // stale or the Mac has not been heard (a sleep, a relay restart) nothing is known to have changed, so `swiped` is left alone.
    let swiped = dev.swiped
    if (swiped && !view.stale && view.heard && (this.d.macOnline?.() ?? true)) {
      const nowTrue = new Set(rows.map((r) => `${this.d.store.pushRef(r.thread)}|${r.real}`))
      const unknown = new Set([...view.unknown].map((t) => this.d.store.pushRef(t)))
      const still = swiped.filter((x) => nowTrue.has(x) || unknown.has(x.split('|')[0] ?? ''))
      if (still.length !== swiped.length)
        setFollowSwiped({ db: this.d.db, crypto: this.d.crypto, clock: this.d.clock }, dev.deviceId, still)
      swiped = still
    }
    const ctx = { db: this.d.db, crypto: this.d.crypto, clock: this.d.clock }
    const target = (token: string) => ({ token, env: dev.env })

    if (dev.activityToken) {
      if (top.length === 0) {
        const empty: FollowContentStateT = { v: 1, rows: [], more: 0 }
        const r = await send(
          target(dev.activityToken),
          {
            timestamp: ts,
            event: 'end',
            'content-state': empty,
            'dismissal-date': ts,
          },
          { ttlS: FOLLOW_END_TTL_S },
        )
        this.noteResult('end', r)
        if (r.ok || r.gone) markFollowSent(ctx, dev.deviceId, { key: null, clearActivity: true })
        return
      }
      const changed = key !== dev.lastKey
      const refreshDue = !view.stale && now - (dev.lastSentAt ?? 0) >= FOLLOW_REFRESH_MS
      if (!changed && !refreshDue) return
      const content = await this.content(dev, top, refs, more, cfg)
      const r = await send(
        target(dev.activityToken),
        {
          timestamp: ts,
          event: 'update',
          'content-state': content,
          'stale-date': ts + Math.floor(FOLLOW_STALE_MS / 1000),
        },
        { priority: changed ? 10 : 5 },
      )
      this.noteResult('update', r)
      if (r.ok) markFollowSent(ctx, dev.deviceId, { key, shown: shownNow })
      else if (r.gone) noteFollowBoxGone(ctx, dev.deviceId) // swiped or ended by iOS: what was shown stays answered
      return
    }

    if (!dev.startToken || top.length === 0 || rules.quiet || view.stale) return
    const worthy = top.filter(
      (r, i) =>
        (r.state === 'waits' || (r.state === 'working' && !rules.atScreen && now - r.first >= FOLLOW_WORKING_MIN_MS)) &&
        // after a swipe, only a row that was not on show then (a thread that newly waits, or work that newly begins) starts a box
        !swiped?.includes(shownNow[i] as string),
    )
    if (worthy.length === 0) return
    if (dev.startedAt !== null && now - dev.startedAt < START_AGAIN_MS) return
    const content = await this.content(dev, top, refs, more, cfg)
    // A one-time ticket for this box's own token: only its hash is kept, and kept BEFORE the push leaves for Apple (the phone can be faster
    // than Apple's answer, and after a timeout the box may exist anyway). A new start replaces the last ticket, which voids it.
    // The phone may have been removed while the rows were sealed (the list was read earlier): no start for a phone that is gone. Nothing awaits
    // between this look and the ticket being stored, so a removal after it finds the ticket and takes it to the ending list.
    if (!followDeviceLive(ctx, dev.deviceId)) return
    const ticket = dev.mark ? randomBytes(32).toString('base64url') : null
    const ticketExp = now + FOLLOW_TICKET_MAX_MS
    if (ticket) storeFollowTicket(ctx, dev.deviceId, ticket, ticketExp)
    const r = await send(target(dev.startToken), {
      timestamp: ts,
      event: 'start',
      'content-state': content,
      'attributes-type': FOLLOW_ATTRIBUTES_TYPE,
      attributes: dev.mark ? { mark: dev.mark, ...(ticket ? { ticket } : {}) } : {},
      'stale-date': ts + Math.floor(FOLLOW_STALE_MS / 1000),
      // Apple's page asks a start to carry an alert; a fixed phrase, no name, and no sound
      alert: FOLLOW_START_ALERT,
    })
    this.noteResult('start', r)
    if (ticket && dev.mark && (r.ok || r.reason === 'Timeout') && !followDeviceLive(ctx, dev.deviceId)) {
      // the phone was removed while Apple was answering and a box may exist: only its late token, posted with this ticket, can end it
      keepEndingTicket(ctx, { env: dev.env, mark: dev.mark, ticket, expMs: ticketExp })
      return
    }
    if (r.ok) {
      this.unanswered.delete(dev.deviceId)
      markFollowSent(ctx, dev.deviceId, { key, shown: shownNow, started: true })
    } else if (r.reason === 'Timeout') {
      // Apple did not answer, and the box may exist anyway: the second unanswered try for the same rows counts as sent, so it is not tried again
      const sig = shownNow.join(',')
      const n = (this.unanswered.get(dev.deviceId)?.sig === sig ? (this.unanswered.get(dev.deviceId)?.n ?? 0) : 0) + 1
      this.unanswered.set(dev.deviceId, { sig, n })
      if (n >= 2) markFollowSent(ctx, dev.deviceId, { key, shown: shownNow, started: true })
      else noteFollowStartFailed(ctx, dev.deviceId, false)
    } else noteFollowStartFailed(ctx, dev.deviceId, r.gone || r.reason === 'Unregistered')
  }

  /** The rows as Apple carries them: reference, state code, and the name only inside a seal for this phone. */
  private async content(
    dev: FollowDevice,
    top: ViewRow[],
    refs: string[],
    more: number,
    cfg: AgentConfigT,
  ): Promise<FollowContentStateT> {
    const grant = this.grantFor(dev.deviceId)
    const rows: FollowContentStateT['rows'] = []
    for (const [i, r] of top.entries()) {
      const name = boxName(r.thread, cfg)
      const seal = grant && name ? await this.seal(dev.deviceId, grant.encPub, name) : undefined
      rows.push({ r: refs[i] as string, s: r.state, ...(seal ? { n: seal } : {}) })
    }
    return { v: 1, rows, more: Math.min(more, 99) }
  }

  /** Would this row carry a seal with the thread's name now? (Not the name itself: nothing about it goes into the change key.) */
  private namedFor(deviceId: string, thread: string, cfg: AgentConfigT): boolean {
    return Boolean(boxName(thread, cfg) && this.grantFor(deviceId))
  }

  private grantFor(deviceId: string): { encPub: string } | null {
    try {
      const g = this.d.store.nativeGrant(deviceId)
      if (!g) return null
      const parsed = NativeGrant.safeParse(JSON.parse(g.grantJson))
      return parsed.success && grantScopes(parsed.data).length > 0 ? { encPub: g.encPub } : null
    } catch {
      return null
    }
  }

  private async seal(deviceId: string, encPub: string, name: string): Promise<SealEnvelopeT | undefined> {
    try {
      return await sealPush({
        encPub,
        deviceId,
        kind: FOLLOW_SEAL_KIND,
        content: { v: 1, s: name, b: '', k: 'system' },
      })
    } catch {
      this.d.log.error({ via: 'activity' }, 'lock screen seal failed; the row reads "A thread"')
      return undefined
    }
  }

  private noteResult(
    event: 'start' | 'update' | 'end',
    r: { ok: boolean; gone: boolean; status?: number; reason?: string },
  ) {
    this.d.log.info(
      {
        via: 'activity',
        event,
        ok: r.ok,
        gone: r.gone,
        ...(r.ok ? {} : { status: r.status ?? 0, reason: r.reason ?? null }),
      },
      'lock screen push',
    )
  }
}
