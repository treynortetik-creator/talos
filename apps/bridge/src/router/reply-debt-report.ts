// The hub's half of the reply debt (#2058). Two jobs, both read from the reply_debt table and workers.json:
//   1. a row marked `due` (the extra pass also ended without an answer) becomes one row in the thread, "<name> read your message but
//      didn't answer", with the Ask again action (the update-resend card, router/update-resend.ts); never silent: if the card cannot be
//      made the plain words are posted instead;
//   2. a thread that runs in a terminal pane (no stream for the bridge to watch) is judged from workers.json: a turn ended after the message
//      was read and nothing answered it. The one more pass is the pointer wake the router already types; the nudge's words reach the
//      session in read_inbound's note (tools/read-inbound.ts). A second end of a turn after that marks the row due.
import { supervisorFresh, type WorkersFileT } from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice, threadRef } from '../context.ts'
import type { Debt, ReplyDebt } from '../reply-debt.ts'
import { unansweredRowTitle } from '../reply-debt-decide.ts'
import { writeWake } from '../worker/files.ts'
import type { WorkerStore } from '../worker/store.ts'

const MAX_FAILURES = 5
const WAKEABLE = /^[a-z]{1,3}_[0-9A-HJKMNP-TV-Z]{26}$/

export type DebtReportDeps = {
  debt: Pick<ReplyDebt, 'due' | 'owedAll' | 'set'>
  /** The thread's name and whether it is archived; undefined: unknown. */
  thread: (id: string) => { name: string; archived: boolean } | undefined
  /** The Ask again card for these messages; false when it could not be shown. */
  offer: (a: { thread: string; name: string; ids: string[] }) => Promise<boolean>
  /** The plain words as a system row in the thread. Rejects when they could not be queued. */
  plain: (thread: string, text: string) => Promise<void>
  /** The claims of these messages are settled (the later "stopped before it answered" row would repeat them). */
  settle: (ids: string[], now: number) => void
  /** A newer owner message of this thread waits unclaimed: the router's own pointer wake is already coming for it. */
  unclaimed: (thread: string) => boolean
  /** Types the pointer into a pane thread (a wake naming these messages). Throws when it could not be written. */
  wake: (thread: string, ids: string[]) => void
  warn?: (msg: string, f?: Record<string, unknown>) => void
}

export class ReplyDebtReport {
  private readonly posting = new Set<string>()
  private readonly failures = new Map<string, number>()
  constructor(private readonly d: DebtReportDeps) {}

  tick(file: WorkersFileT | null, now: number): void {
    try {
      this.panes(file, now)
      this.rows(now)
    } catch (e) {
      this.d.warn?.('reply debt report failed', { error: (e as Error).message })
    }
  }

  private panes(file: WorkersFileT | null, now: number): void {
    if (!file || !supervisorFresh(file, now)) return
    for (const row of this.d.debt.owedAll()) {
      const e = file.threads[row.session]
      if (row.session === 'main' || !e || e.runtime === 'sdk') continue
      // a turn in progress, a wait on the owner or a usage limit is not an end
      if (e.state !== 'live' || e.turn_started_at || e.needs_you || e.dialog || e.limit_wait) continue
      if (this.d.unclaimed(row.session)) continue // its wake reads this message too; ours would overwrite it
      const ended = e.last_turn_at ? Date.parse(e.last_turn_at) : Number.NaN
      if (!Number.isFinite(ended)) continue
      if (row.state === 'open' && ended >= row.at) this.nudgePane(row)
      else if (row.state === 'nudged' && ended > (row.nudged_at ?? Number.POSITIVE_INFINITY))
        this.d.debt.set([row.message_id], 'due')
    }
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
    plain: async (thread, text) => {
      await postSystemNotice(ctx, text, { thread: threadRef(ctx, thread) })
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
    warn: (msg, f) => ctx.log.warn(msg, f),
  })
}
