// The hub's half of the reply debt (#2058), read from the reply_debt table and workers.json: a row marked `due` becomes one row in the
// thread ("<name> read your message but didn't answer", with the Ask again action); a thread that runs in a terminal pane (no stream
// for the bridge to watch) is judged from workers.json: a turn ended after the message was read and nothing answered it. While a job
// the agent started for the message runs, the pane thread is not judged (a command or monitor, which may never end, holds it for
// STILL_AFTER_MS at most): what runs is read from the list the kit's Stop hook writes at each turn's end (kit/hooks/mod-fallback.py). A
// job's end starts a turn of its own, whose end writes the list again (#2484). The nudge's words reach the session in read_inbound's
// note (tools/read-inbound.ts).
import { join } from 'node:path'
import { supervisorFresh, type WorkerEntryT, type WorkersFileT } from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import { smallText } from '../fsutil.ts'
import { DEBT_MAX_AGE_MS, type Debt, debtTouchedAt, type ReplyDebt } from '../reply-debt.ts'
import { STILL_LINE, unansweredRowTitle } from '../reply-debt-decide.ts'
import { STILL_AFTER_MS } from '../reply-debt-turn.ts'
import { writeWake } from '../worker/files.ts'
import type { WorkerStore } from '../worker/store.ts'

const MAX_FAILURES = 5
const WAKEABLE = /^[a-z]{1,3}_[0-9A-HJKMNP-TV-Z]{26}$/

export type DebtReportDeps = {
  debt: Pick<ReplyDebt, 'due' | 'owedAll' | 'set' | 'takeStill' | 'hold' | 'askStill'>
  /** The thread's name and whether it is archived; undefined: unknown. */
  thread: (id: string) => { name: string; archived: boolean } | undefined
  /** The Ask again card for these messages; false when it could not be shown. */
  offer: (a: { thread: string; name: string; ids: string[] }) => Promise<boolean>
  /** The plain words as a system row in the thread; `silent`: without a phone notification. Rejects when they could not be queued. */
  plain: (thread: string, text: string, silent?: true) => Promise<void>
  /** The claims of these messages are settled (the later "stopped before it answered" row would repeat them). */
  settle: (ids: string[], now: number) => void
  /** A newer owner message of this thread waits unclaimed: the router's own pointer wake is already coming for it. */
  unclaimed: (thread: string) => boolean
  /** Types the pointer into a pane thread (a wake naming these messages). Throws when it could not be written. */
  wake: (thread: string, ids: string[]) => void
  /** What still ran in the background when this Claude session's last turn ended; null: not known (no kit hook in that folder). */
  jobs?: (sessionId: string) => Jobs | null
  warn?: (msg: string, f?: Record<string, unknown>) => void
}

/** `helpers`: those of `ids` that are no command or monitor. They end by themselves. */
type Jobs = { at: number; ids: string[]; helpers: string[] }

/** The list the kit's Stop hook wrote for this session; null when there is none or it does not fit. */
function readJobs(home: string, sessionId: string): Jobs | null {
  try {
    const text = smallText(join(home, 'state', 'agents-stop', `${sessionId}.json`), 256 * 1024, true)
    const o = JSON.parse(text ?? 'null') as { v?: unknown; at?: unknown; background_tasks?: unknown } | null
    if (o?.v !== 1 || typeof o.at !== 'number' || !Array.isArray(o.background_tasks)) return null
    const tasks = o.background_tasks.filter((t): t is { id: string; type?: unknown } => typeof t?.id === 'string')
    const helpers = tasks.filter((t) => typeof t.type === 'string' && !/bash|shell|monitor/i.test(t.type))
    return { at: o.at, ids: tasks.map((t) => t.id), helpers: helpers.map((t) => t.id) }
  } catch {
    return null
  }
}

const ms = (iso: string | null | undefined): number => Date.parse(iso ?? '') // no time reads as NaN: no compare with it holds

/**
 * A pane thread's row that a dead session left behind: the session that read it is gone, and more than DEBT_MAX_AGE_MS passed between the
 * last thing known of it (the row, its last turn's end, its own end) and the start of the next session, or now when none has started.
 * Never while the session that read it lives, however long the Mac slept in its turn (#2269). Only `started_at` tells sessions apart:
 * `turn_started_at` also moves when a second pointer is typed into a turn that still runs.
 */
function leftBehind(row: Debt, e: WorkerEntryT, now: number): boolean {
  const gone = e.state === 'off' || e.state === 'parked' || e.state === 'failed'
  const until = gone ? now : ms(e.started_at)
  const touched = debtTouchedAt(row)
  if (!(until > touched)) return false
  // a time after the start is the new session's own and says nothing about the old one
  const known = [ms(e.last_turn_at), ms(e.parked_at), ms(e.error?.at)].filter((t) => t <= until)
  return until - Math.max(touched, ...known) > DEBT_MAX_AGE_MS
}

export class ReplyDebtReport {
  private readonly posting = new Set<string>()
  private readonly failures = new Map<string, number>()
  /** By message: the jobs that already ran when a pane thread read it (a dev server). They are not its work. */
  private readonly before = new Map<string, readonly string[]>()
  constructor(private readonly d: DebtReportDeps) {}

  tick(file: WorkersFileT | null, now: number): void {
    try {
      this.panes(file, now)
      this.rows(now)
      this.stills()
    } catch (e) {
      this.d.warn?.('reply debt report failed', { error: (e as Error).message })
    }
  }

  private panes(file: WorkersFileT | null, now: number): void {
    if (!file || !supervisorFresh(file, now)) return
    const owed = this.d.debt.owedAll()
    const live = new Set(owed.map((d) => d.message_id))
    for (const id of this.before.keys()) if (!live.has(id)) this.before.delete(id)
    const held = new Map<string, Set<string>>()
    for (const row of owed) {
      const e = file.threads[row.session]
      if (row.session === 'main' || !e || e.runtime === 'sdk') continue
      if (leftBehind(row, e, now)) {
        this.d.debt.set([row.message_id], 'abandoned')
        continue
      }
      const running = this.running(row, e) // before the next line: it notes what ran while the turn that read the message still goes on
      // a turn in progress, a wait on the owner or a usage limit is not an end
      if (e.state !== 'live' || e.turn_started_at || e.needs_you || e.dialog || e.limit_wait) continue
      if (this.d.unclaimed(row.session)) continue // its wake reads this message too; ours would overwrite it
      const waiting = held.get(row.session) ?? new Set<string>()
      held.set(row.session, waiting)
      if (running) {
        waiting.add(row.message_id)
        const long = now - row.at >= STILL_AFTER_MS
        if (long && !row.still) this.d.debt.askStill([row.message_id])
        if (!long || running === 'helper') continue
      }
      const ended = e.last_turn_at ? Date.parse(e.last_turn_at) : Number.NaN
      if (!Number.isFinite(ended)) continue
      if (row.state === 'open' && ended >= row.at) this.nudgePane(row)
      else if (row.state === 'nudged' && ended > (row.nudged_at ?? Number.POSITIVE_INFINITY))
        this.d.debt.set([row.message_id], 'due')
    }
    for (const [session, ids] of held) this.d.debt.hold(session, ids)
  }

  /** What the last turn since this message was read left running that was not there before it. Not known: null. */
  private running(row: Debt, e: WorkerEntryT): 'job' | 'helper' | null {
    const jobs = e.session_id ? (this.d.jobs?.(e.session_id) ?? null) : null
    const since = jobs !== null && jobs.at >= row.at
    // a message already held when the bridge started again stays held; one first seen after its turn ended is judged as always
    if (!this.before.has(row.message_id) && (!since || row.held_at))
      this.before.set(row.message_id, since ? [] : (jobs?.ids ?? []))
    const before = this.before.get(row.message_id)
    if (!since || !before || jobs.at < ms(e.started_at)) return null // a session started since took its jobs with it
    const own = jobs.ids.filter((id) => !before.includes(id))
    if (own.some((id) => jobs.helpers.includes(id))) return 'helper'
    return own.length > 0 ? 'job' : null
  }

  private nudgePane(row: Debt): void {
    const ids = [row.message_id].filter((id) => WAKEABLE.test(id))
    if (ids.length === 0) return void this.d.debt.set([row.message_id], 'due') // nothing a pointer can name: the row is better than silence
    this.d.debt.set([row.message_id], 'nudged') // before the wake: a crash between the two means no second nudge
    try {
      this.d.wake(row.session, ids)
    } catch (e) {
      this.d.debt.set([row.message_id], 'open')
      this.d.warn?.('reply debt wake not written', { error: (e as Error).message })
    }
  }

  private rows(now: number): void {
    const byThread = new Map<string, string[]>()
    for (const r of this.d.debt.due()) byThread.set(r.thread_id, [...(byThread.get(r.thread_id) ?? []), r.message_id])
    for (const [thread, ids] of byThread) {
      const t = this.d.thread(thread)
      if (t?.archived) {
        this.d.debt.set(ids, 'abandoned') // the owner put the thread away: nothing to tell him there
        continue
      }
      const key = `${thread}:${ids.join(',')}`
      if (this.posting.has(key) || (this.failures.get(key) ?? 0) >= MAX_FAILURES) continue
      this.posting.add(key)
      const name = t?.name ?? thread
      void this.post(thread, name, ids, now, key).finally(() => this.posting.delete(key))
    }
  }

  private stills(): void {
    for (const thread of this.d.debt.takeStill()) {
      if (this.d.thread(thread)?.archived) continue
      void this.d
        .plain(thread, STILL_LINE, true)
        .catch((e) => this.d.warn?.('still working line not posted', { error: (e as Error).message }))
    }
  }

  private async post(thread: string, name: string, ids: string[], now: number, key: string): Promise<void> {
    try {
      const shown = await this.d.offer({ thread, name, ids }).catch(() => false)
      if (!shown) await this.d.plain(thread, `${unansweredRowTitle(name)}.`)
      this.d.debt.set(ids, 'posted')
      this.failures.delete(key)
      try {
        this.d.settle(ids, now)
      } catch (e) {
        this.d.warn?.('reply debt claims not settled', { error: (e as Error).message })
      }
    } catch (e) {
      this.failures.set(key, (this.failures.get(key) ?? 0) + 1)
      this.d.warn?.('reply debt row not posted', { error: (e as Error).message })
    }
  }
}

/** The hub's reply-debt report for this bridge, or undefined when its context keeps no debt record (a test's fake). */
export function debtReportFor(
  ctx: BridgeContext,
  store: Pick<WorkerStore, 'settleClaims' | 'unclaimed'>,
): ReplyDebtReport | undefined {
  const debt = ctx.seen.debt
  if (!debt) return undefined
  return new ReplyDebtReport({
    debt,
    thread: (id) => {
      const t = ctx.config.thread(id)
      return t ? { name: t.name, archived: t.archived === true } : undefined
    },
    offer: async (a) => (await ctx.updateResend?.offer({ ...a, why: 'unanswered' })) ?? false,
    plain: async (thread, text, silent) => {
      await postSystemNotice(ctx, text, { thread: threadRef(ctx, thread), ...(silent ? { silent } : {}) })
    },
    settle: (ids, at) => store.settleClaims(ids, at),
    unclaimed: (thread) => store.unclaimed(thread).length > 0,
    wake: (thread, ids) =>
      writeWake(
        ctx.paths.home,
        {
          v: 1,
          thread_id: thread,
          message_ids: ids,
          at: new Date(ctx.clock.now()).toISOString(),
          reason: 'message',
          action: 'pointer',
        },
        (msg, f) => ctx.log.warn(msg, f),
      ),
    jobs: (sessionId) => readJobs(ctx.paths.home, sessionId),
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
}
