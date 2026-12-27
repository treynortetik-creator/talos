// `schedule_run_now`: Main asks, the owner taps, the bridge does what the app's Run now does (startRunNow). Every call is one
// card, "Run <job> now?", made by the bridge: an agent's own card can never be one (its kinds do not include `config`, and
// only an actor-`bridge` row reaches the answer here). Each function runs with `this` set to the ScheduleService.
import {
  bindingFrom,
  Card,
  type CardBinding,
  type CardT,
  clipUnits,
  newId,
  payloadHash,
  runsOnDate,
  type ScheduleT,
  safeLine,
  validateCard,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { machineName } from '../owner-words.ts'
import { PERMISSION_CARD_EXPIRY_MS } from '../permission-mode.ts'
import { assertFrameFits } from '../transport.ts'
import { lastOwnerThread } from '../trust.ts'
import type { ClosedAdapter } from './closed-adapter.ts'
import { type Discovered, localZone } from './discovery.ts'
import type { ScheduleService } from './service.ts'
import { runNowRefusal, tellUntested } from './service-frames.ts'
import { fail, type ToolOut, yes } from './service-shared.ts'

type RunNow = { job_id: string; etag: string }

const CARD_KEY = (id: string) => `run_now_card:${id}`
const NOT_NOW_KEY = (id: string) => `run_now_not_now:${id}`
/** "Not now" holds this long for that job. */
const NOT_NOW_MS = 10 * 60_000

const runNowOf = (binding: Pick<CardBinding, 'payload'>): RunNow | undefined => {
  const r = (binding.payload as { run_now?: Partial<RunNow> } | null | undefined)?.run_now
  return typeof r?.job_id === 'string' && typeof r.etag === 'string' ? (r as RunNow) : undefined
}

/** A card this file made. */
export const isRunNowCard = (binding: Pick<CardBinding, 'kind' | 'payload'>): boolean =>
  binding.kind === 'config' && runNowOf(binding) !== undefined

/** ...and the ledger says the bridge made it: only such a row is answered here. */
export const isRunNowRow = (row: Pick<LedgerRow, 'actor' | 'binding'>): boolean =>
  row.actor === 'bridge' && isRunNowCard(row.binding)

/** The job as it is now, or why it can't be run: what both the ask and the tap look at. */
async function runnable(
  this: ScheduleService,
  jobId: string,
): Promise<{ why: string; held?: boolean } | { job: ScheduleT; d: Discovered }> {
  const d = await this.ensure()
  if (d.state !== 'ready') return { why: (d.adapter as ClosedAdapter).agentText() }
  const snap = await this.safeSnapshot()
  const ro = this.readOnly(d, snap)
  if (ro) return { why: ro }
  const job = snap?.schedules.find((s) => s.id === jobId)
  if (!job) return { why: `No scheduled job "${jobId}".` }
  const no = runNowRefusal.call(this, job, 'default')
  if (no.ok) return { job, d }
  return {
    why:
      no.code === 'held' ? `Not started. ${no.message} Open the job in Schedules and press Review change.` : no.message,
    held: no.code === 'held',
  }
}

/** What this run does to the planned one, by the rules Chronos claims a Run now by (chronoslib.py run_now_key, last_night_key). */
function planLine(job: ScheduleT, now: number, tz: string): string {
  const stays = 'Runs once now. Its schedule stays.'
  if (job.when.type === 'times') return stays // an extra run: it takes none of the day's times
  const format = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { ...o, timeZone: tz })
  const clock = format({ hour: 'numeric', minute: '2-digit' })
  const date = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(ms)
  const next = job.next_run ? Date.parse(job.next_run) : 0
  const today = next > now && date(next) === date(now)
  if (job.when.type === 'once') {
    if (next <= now) return "Runs once now. It won't run again."
    const day = format({ weekday: 'short', month: 'short', day: 'numeric' })
    const at = today ? `at ${clock.format(next)}` : `on ${day.format(next)}, ${clock.format(next)}`
    return `Runs now instead of ${at}. It won't run again.`
  }
  // `waiting` with a run still ahead today is yesterday's, still open: this run is that one
  if (!today || job.today === 'waiting') return stays
  // just after midnight it counts as last night's run
  const yesterday = new Date(Date.parse(`${date(now)}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
  if (next - now > 12 * 3_600_000 && runsOnDate(job.when, yesterday)) return stays
  return `Runs once now. This counts as today's run; the ${clock.format(next)} run won't happen.`
}

function runCard(this: ScheduleService, job: ScheduleT): CardT | string {
  const now = this.ctx.clock.now()
  // the job's name is someone's text: one line, cut short
  const name = clipUnits(safeLine(job.name), 80)
  const plan = planLine(job, now, this.lastGood?.health.tz ?? localZone())
  const parsed = Card.safeParse({
    id: newId('c'),
    thread_id: lastOwnerThread(this.ctx) ?? this.ctx.config.config.default_thread,
    kind: 'config',
    title: `Run ${name} now?`,
    summary: plan,
    destination: [{ label: 'Computer', value: clipUnits(machineName(), 80) }],
    body: `Job: ${name} (${job.id})\n${plan}`,
    body_format: 'plain',
    fields: [],
    attachments: [],
    primary_label: 'Run',
    kill_label: 'Not now',
    allow_edit: false,
    allow_revise: false,
    risk: 'low',
    origin: 'background',
    payload: { v: 1, run_now: { job_id: job.id, etag: job.etag } satisfies RunNow },
    payload_hash: `sha256:${'0'.repeat(64)}`,
    state: 'pending',
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + PERMISSION_CARD_EXPIRY_MS).toISOString(),
  })
  if (!parsed.success) return `the card could not be drawn (${parsed.error.issues[0]?.path.join('.')})`
  const card: CardT = parsed.data
  const issues = validateCard(card)
  if (issues.length) return `the card could not be drawn (${issues.join(', ')})`
  card.payload_hash = payloadHash(bindingFrom(card))
  return card
}

/** The tool: answers at once. One card per job at a time; one step on the schedule queue, so two calls make one card. */
export function askRunNow(this: ScheduleService, jobId: string): Promise<ToolOut> {
  return this.enqueue(async () => {
    const { ctx } = this
    if (Number(ctx.store.kvGet(NOT_NOW_KEY(jobId)) ?? 0) > ctx.clock.now())
      return fail("Not asked: the owner said not now to running that job. Don't ask again for ten minutes.")
    const r = await runnable.call(this, jobId)
    if ('why' in r)
      return fail(r.held ? `${r.why} Tell the owner this in one plain sentence. Asking again won't help.` : r.why)
    if (!ctx.env.relayUrl)
      return fail("Not asked: without a Talos server a job can't be run early here. It runs at its own time.")
    if (!this.relayTakesConfigCards()) return fail('Not asked: the relay has to be updated first.')
    const asked = yes('The owner has a card. The job runs only if they tap Run.')
    const open = ctx.store.kvGet(CARD_KEY(jobId))
    if (open && ctx.ledger.get(open)?.state === 'pending') return asked
    const card = runCard.call(this, r.job)
    if (typeof card === 'string') return fail(`Not asked: ${card}.`)
    const frame = cardCreateFrame(ctx.clock.now(), card)
    try {
      assertFrameFits(frame)
      ctx.ledger.create(card, 'bridge')
      ctx.store.kvSet(CARD_KEY(jobId), card.id)
      await ctx.transport.sendDurable(frame)
    } catch (e) {
      // a card the owner never got must not count as asked
      try {
        ctx.store.kvDelete(CARD_KEY(jobId))
        ctx.ledger.expire(card.id)
        ctx.expiry?.cancel(card.id)
      } catch {}
      return fail(`Not asked: the card could not be sent (${(e as Error).message}).`)
    }
    ctx.expiry?.sync()
    return asked
  })
}

async function end(this: ScheduleService, row: LedgerRow, ok: boolean, text: string): Promise<void> {
  const { ctx } = this
  ctx.ledger.finish(row.id, ok)
  await ctx.transport
    .sendDurable(
      cardUpdateFrame(ctx.clock.now(), {
        card_id: row.id,
        state: ok ? 'done' : 'failed',
        result: { ok, text: clipUnits(text, 500), at: new Date(ctx.clock.now()).toISOString() },
      }),
    )
    .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
}

/** The owner answered (inbound has checked the tap and moved the ledger, so a second tap never gets here). */
export function onRunCardResolved(this: ScheduleService, row: LedgerRow, action: string, via: string): Promise<void> {
  const asked = runNowOf(row.binding)
  if (action !== 'primary') {
    if (action === 'kill' && asked)
      this.ctx.store.kvSet(NOT_NOW_KEY(asked.job_id), String(this.ctx.clock.now() + NOT_NOW_MS))
    return Promise.resolve()
  }
  return this.enqueue(async () => {
    // only the owner's signed tap in the app
    if (!asked || via !== 'card.resolve') return end.call(this, row, false, 'Not started. Tap Run in the app.')
    const progress = { started: false }
    try {
      const r = await runnable.call(this, asked.job_id)
      if ('why' in r) return await end.call(this, row, false, r.why)
      if (r.job.etag !== asked.etag)
        return await end.call(this, row, false, 'Not started. The job changed after this card was made. Ask again.')
      const run = await this.startRunNow(r.job, r.d, { where: 'default', again: true, progress })
      if (!run.ok) return await end.call(this, row, false, run.message)
      if (run.untested) await tellUntested.call(this, r.job)
      await end.call(this, row, true, 'It will run now.')
      await this.refresh()
    } catch (e) {
      this.log('run now card failed', { job: asked.job_id, started: progress.started, error: (e as Error).message })
      await end.call(
        this,
        row,
        false,
        progress.started ? 'It may or may not have started. Check Schedules.' : 'Not started. Ask again.',
      )
    }
  })
}

/** Once per process: a Run that was in flight when the bridge stopped is ended in words, never run again. */
export function recoverRunCards(this: ScheduleService): Promise<void> {
  const rows = this.ctx.ledger.list('resolved').filter((r) => isRunNowRow(r) && r.resolution?.action === 'primary')
  return Promise.all(
    rows.map((r) => end.call(this, r, false, 'Talos restarted. Check Schedules before asking again.')),
  ).then(() => {})
}
