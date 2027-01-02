// Which sessions work on something asked aloud. The mark (always-allow.ts) goes with the work: it is set when the words or a hand-off are
// given to a session, and taken away only when that session is seen to rest and no card of it waits for a tap: the work goes on after the
// tap. So it lasts as long as the work does, and past a restart. A tap is also needed for 15 minutes after the mark is taken away.
// What the work waits for meanwhile (a wake, the plan's limit, a job another session or a linked machine has) carries the mark and gives it
// to the turn it starts.
import { leadThreadFor, WAKE_MAX_DAYS } from '@talos-app/protocol'
import { markHeardLately, markSpokenTurn, noteHeard, spokenSince, spokenTurns } from '../always-allow.ts'
import type { BridgeContext } from '../context.ts'
import { originalId } from '../sent-again-id.ts'
import { cutWorkGoesOn, mainActivity, ownTimers, sessionWorks, workerActivity } from '../session-activity.ts'
import { cutMarkerFresh } from '../supervisor/main-continuation.ts'
import { limitWakeComing } from '../wake-me/limit-reset.ts'
import { WorkersReader } from '../worker/files.ts'
import type { HandoffRow } from '../worker/handoff.ts'
import { WorkerStore } from '../worker/store.ts'

/** Looks are counted, not time: a Mac that slept has looked at nothing meanwhile. */
const LOOK_MS = 10_000
/** A minute of rest: between two turns of one request a session rests for a moment. */
const RESTED = 6
/** A session nobody can look into (an older way to run it): 15 minutes of looks. */
const UNSEEN = 90
/** By the id of the message that will wake the session, or of the job it waits for: since when. */
const CARRIED = 'handsfree.carried:'
/** The timers a chat's session runs itself, by id: when each fires, or 0 for one that was not set for what was asked aloud. */
const TIMERS = 'handsfree.timers:'
/** Claude can fire one a little early, and late when the session is busy or the Mac slept: for 15 minutes of looks (UNSEEN). */
const TIMER_EARLY_MS = 2 * 60_000
const job = (row: HandoffRow) => `${row.lead}:${row.num}`

export class SpokenTurns {
  private readonly rested = new Map<string, number>()
  /** Looks since a timer came due, by chat and timer. */
  private readonly due = new Map<string, number>()
  private timer: unknown
  private stopped = false
  constructor(private readonly ctx: BridgeContext) {
    markHeardLately(ctx)
    const old = ctx.clock.now() - (WAKE_MAX_DAYS + 1) * 24 * 3600_000
    for (const key of ctx.store.kvKeys(CARRIED)) if (Number(ctx.store.kvGet(key)) < old) ctx.store.kvDelete(key)
    this.watch()
  }

  /** `thread`: any chat the session answers. */
  mark(thread: string) {
    if (!spokenTurns(this.ctx).includes(thread)) this.noteTimers(thread, false, true)
    markSpokenTurn(this.ctx, thread, true)
    this.rested.delete(thread)
    this.watch()
  }
  /** The session that answers `thread` now waits for `id`: if it works on something asked aloud, `id` carries that. */
  carry(id: string, thread: string, spoken = false) {
    if (spoken || this.marked(thread)) this.ctx.store.kvSet(`${CARRIED}${id}`, String(this.ctx.clock.now()))
  }
  carried(id: string) {
    return this.ctx.store.kvGet(`${CARRIED}${id}`) !== undefined
  }
  drop(id: string) {
    if (this.carried(id)) this.ctx.store.kvDelete(`${CARRIED}${id}`)
  }
  /** The message `id` answers `job`, sent from here. */
  answered(job: string, id: string) {
    if (this.carried(job)) this.ctx.store.kvSet(`${CARRIED}${id}`, String(this.ctx.clock.now()))
  }
  /** A stored message is handed over, maybe long after it was said, or what carries the mark wakes its session. */
  handed(messageId: string, thread: string) {
    if (this.carried(messageId) || this.ctx.store.getMessage(originalId(messageId))?.via === 'voice') this.mark(thread)
  }
  /** The owner types to a session at rest: that turn is about typed words. One that works, or has a card waiting, goes on with the spoken ones. */
  typed(thread: string) {
    const { ctx } = this
    try {
      const session = this.lead(thread)
      const marked = spokenTurns(ctx).filter((t) => this.lead(t) === session)
      if (!marked.length || sessionWorks(ctx, session ?? null) || this.goesOn(session)) return
      if (marked.some((t) => this.cardWaits(t))) return
      for (const t of marked) {
        this.noteTimers(t, true)
        markSpokenTurn(ctx, t, false)
      }
    } catch (e) {
      ctx.log.warn('spoken request not looked at', { error: (e as Error).message }) // the mark stays
    }
  }
  /** One session gives another a job, or its answer: the request moves with it. */
  passedOn(row: HandoffRow) {
    const main = this.ctx.config.config.default_thread
    const from = row.dir === 'to_lead' || row.from_main ? main : (row.source ?? row.lead)
    const answers = row.dir === 'to_main' && row.num !== undefined && this.carried(job(row))
    if (!answers && !this.marked(from)) return
    this.mark(row.dir === 'to_main' ? main : row.lead)
    if (row.dir === 'to_main') return
    this.carry(row.id, from)
    if (row.num !== undefined) this.carry(job(row), from)
  }
  stop() {
    this.stopped = true
    this.ctx.clock.clearTimeout(this.timer)
  }

  private marked(thread: string) {
    const session = this.lead(thread)
    return spokenTurns(this.ctx).some((t) => this.lead(t) === session)
  }
  private lead(thread: string) {
    return leadThreadFor(this.ctx.config.config, thread)
  }
  /**
   * A restart cut the turn and the session is to go on with it: that is not rest. For a day at most, as Main's own marker: a turn never
   * gone on with holds no mark for ever. One the plan's limit cut is the same until its wake is set, which then carries the mark.
   */
  private goesOn(lead: string | undefined) {
    const { ctx } = this
    if (limitWakeComing(ctx, lead === undefined ? { kind: 'main' } : { kind: 'thread', thread: lead })) return true
    if (!cutWorkGoesOn(ctx, lead)) return false
    if (lead === undefined) return true // Main's marker is already too old after a day
    const file = new WorkersReader(ctx.paths.home).read()
    const cut = file?.threads[lead]?.cut_turn
    // without a cut turn it is a turn the supervisor left running when it went away: as old as its last sign of life
    const at = cut?.goes_on ? cut.at : file?.supervisor.heartbeat_at
    return cutMarkerFresh(Date.parse(at ?? ''), ctx.clock.now())
  }
  /** A card of the session that answers `thread`, made since the words were said, waits for a tap. An older one is not about them. */
  private cardWaits(thread: string) {
    const { ctx } = this
    const since = spokenSince(ctx, thread)
    const cards = ctx.ledger.list('pending').filter((c) => Date.parse(c.created_at) >= since)
    if (!cards.length) return false
    const session = this.lead(thread)
    const store = new WorkerStore(ctx.store.db)
    return cards.some((c) => {
      const by = store.cardRaiser(c.id) ?? ctx.schedules?.cardProposer(c.id)
      // Main's own cards name nobody, and can stand in any chat
      return by ? this.lead(by) === session : !session || this.lead(c.thread_id) === session
    })
  }
  /**
   * Keeps the list of the timers this chat's session runs itself (ScheduleWakeup lives in its process, so no message of ours comes with it).
   * One that is new while the mark stands carries it. True when such a one fires about now. Claude gives a resumed session its timers back
   * (CronCreate) but names them only after its first turn: until then what was known stays, and one counts as firing when the session works.
   */
  private noteTimers(thread: string, marked: boolean, starts = false) {
    const { ctx } = this
    const now = ctx.clock.now()
    const key = `${TIMERS}${thread}`
    const was = ctx.store.kvGet(key) ?? '{}'
    const known = JSON.parse(was) as Record<string, number>
    const lead = this.lead(thread)
    const named = ownTimers(ctx, lead)
    const timers: Record<string, number> = named ? {} : known
    for (const { id, at } of named ?? []) timers[id] = known[id] ?? (marked ? at : 0)
    let fires = false
    for (const [id, at] of Object.entries(timers)) {
      if (!at || now < at - TIMER_EARLY_MS) continue
      const looks = (this.due.get(`${thread} ${id}`) ?? 0) + 1
      this.due.set(`${thread} ${id}`, looks)
      if (looks <= UNSEEN) fires = true
      else if (!named) delete timers[id]
    }
    const times = Object.values(timers)
    if (!times.some((at) => at > 0 || marked || starts)) ctx.store.kvDelete(key)
    else if (JSON.stringify(timers) !== was) ctx.store.kvSet(key, JSON.stringify(timers))
    return fires && (named !== undefined || sessionWorks(ctx, lead ?? null))
  }
  private watched() {
    const timers = this.ctx.store.kvKeys(TIMERS).map((key) => key.slice(TIMERS.length))
    return [...new Set([...spokenTurns(this.ctx), ...timers])]
  }
  private watch() {
    if (this.stopped || this.timer !== undefined || !this.watched().length) return
    this.timer = this.ctx.clock.setTimeout(() => {
      this.timer = undefined
      try {
        for (const thread of this.watched()) this.look(thread)
      } catch (e) {
        this.ctx.log.warn('spoken request not looked at', { error: (e as Error).message }) // the mark stays
      }
      this.watch()
    }, LOOK_MS)
    ;(this.timer as { unref?: () => void } | undefined)?.unref?.()
  }
  private look(thread: string) {
    const { ctx } = this
    const marked = spokenTurns(ctx).includes(thread)
    const fires = this.noteTimers(thread, marked)
    if (!marked) return fires ? this.mark(thread) : undefined
    const lead = this.lead(thread)
    const { state } = lead ? workerActivity(ctx, lead) : mainActivity(ctx)
    if (
      fires ||
      this.cardWaits(thread) ||
      this.goesOn(lead) ||
      (state !== 'unknown' && sessionWorks(ctx, lead ?? null))
    )
      return void this.rested.delete(thread)
    const looks = (this.rested.get(thread) ?? 0) + (state === 'idle' ? UNSEEN / RESTED : 1)
    this.rested.set(thread, looks)
    if (looks < UNSEEN) return
    this.rested.delete(thread)
    markSpokenTurn(ctx, thread, false)
    noteHeard(ctx) // the 15 minutes start again
  }
}
