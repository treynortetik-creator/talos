// Job memory (docs/SCHEDULES.md "Job memory"): a job can opt in to remembering. The real bridge, real Chronos, an injected clock.
// With memory on, each run's prompt carries the job's last 3 results and a small notepad the run may rewrite when it reports
// done. Nothing of one job reaches another, and what comes back from earlier runs is data, never the owner's words.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE, ScheduleCardPayload, ScheduleSnapshot } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { Notification } from '../../src/notify.ts'
import { ownerAskedQuietly } from '../../src/trust.ts'
import {
  draft,
  longTimeouts,
  MON_0700_EDT,
  type Req,
  readSidecar,
  type SchedHarness,
  startSched,
  waitFor,
} from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

// ---- helpers --------------------------------------------------------------------------------------------------------

const etagOf = (id: string) => h.jobs().find((j) => j.id === id)?.etag as string

async function patchAndApprove(change: Record<string, unknown>) {
  const f = await h.app.patchSchedule(change, 'general')
  await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  const cc = await h.app.expectFrame(
    'card.create',
    (c) => c.card.kind === 'schedule' && (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
    { direction: 'in' },
  )
  const card = cc.card as CardT
  const payload = ScheduleCardPayload.parse(card.payload)
  const token = h.relay.mintStepup(`card:${card.id}`)
  await h.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: token })
  const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
    direction: 'in',
    timeoutMs: 10_000,
  })
  expect(upd.result?.ok, upd.result?.text).toBe(true)
  return { card, payload }
}
const setMemory = (id: string, on: boolean) =>
  patchAndApprove({ op: 'update', id, base_etag: etagOf(id), set: { memory: on } })

async function snapshotOf() {
  await h.advance(2_100)
  const f = await h.app.listSchedules()
  const s = await h.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
    answerTo: f,
    direction: 'in',
    timeoutMs: 10_000,
  })
  return ScheduleSnapshot.parse(s.snapshot)
}

const runNotes = (id: string) => h.notesOf('schedule_run').filter((n) => n.meta.schedule_id === id)
const memFile = (id: string) => join(h.home, 'job-memory', `${id}.json`)

/** Run now, as the session would: offered, claimed, done. Returns the notification the agent got and the tool's answer. */
async function runNow(
  id: string,
  o: { summary?: string; notepad?: string; ok?: boolean } = {},
): Promise<{ note: Notification; done: string }> {
  const before = runNotes(id).length
  if (before > 0) await h.advance(2 * 60_000 + 1_000) // let the earlier run settle before the next one
  const f = await h.app.runScheduleNow(id, { again: before > 0 })
  await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  await waitFor(() => runNotes(id).length === before + 1, 10_000, `run ${before + 1} of ${id}`)
  const note = runNotes(id)[before] as Notification
  const runId = note.meta.run_id as string
  expect(await h.agent.start(runId)).toBe('GO')
  const r = await h.bridge.callTool('schedule_run_done', {
    run_id: runId,
    ok: o.ok ?? true,
    summary: o.summary ?? 'Digest posted.',
    ...(o.notepad !== undefined ? { notepad: o.notepad } : {}),
  })
  return { note, done: r.content[0]?.text ?? '' }
}

/** The memory part of a notification: everything after its "--- memory" line. */
const memoryPart = (n: Notification) => {
  const i = n.content.indexOf('--- memory')
  return i < 0 ? '' : n.content.slice(i)
}
const jobPart = (n: Notification) =>
  n.content.slice(0, n.content.indexOf('--- memory') < 0 ? undefined : n.content.indexOf('--- memory'))

// ---- switching it on --------------------------------------------------------------------------------------------------

describe('switching memory on', () => {
  test('on through an edit of a job that already exists: switching it ON is a high-risk card that says what it widens, and it saves without touching the scheduler', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [draft()] })
    const { card, payload } = await setMemory('daily-digest', true)
    expect(card.risk).toBe('high')
    expect(card.body).toContain('Memory: off → on')
    expect(card.body).toContain("Future runs will see the last 3 results and this job's notepad.")
    expect(payload.change.op === 'update' && Object.keys(payload.change.set)).toEqual(['memory'])
    expect((readSidecar(h) as { jobs: Record<string, { memory?: boolean }> }).jobs['daily-digest']?.memory).toBe(true)
    expect(h.chronos.calls).not.toContain('apply')
    expect((await snapshotOf()).schedules.find((j) => j.id === 'daily-digest')?.memory).toBe(true)
  })

  test('the agent cannot switch it on alone: schedule_propose only makes a high-risk card, and nothing changes until the owner approves it', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [draft()] })
    await h.app.sendMessage('inbox', 'let the digest remember')
    await h.waitNotes(1)
    const res = await h.bridge.callTool('schedule_propose', {
      op: 'update',
      id: 'daily-digest',
      thread_id: 'inbox',
      reason: 'The owner asked.',
      memory: true,
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const id = /card (c_[0-9A-HJKMNP-TV-Z]{26}) pending/.exec(res.content[0]?.text ?? '')?.[1]
    const cc = await h.app.expectFrame('card.create', (c) => c.card.id === id, { direction: 'in' })
    expect((cc.card as CardT).risk).toBe('high')
    expect((cc.card as CardT).body).toContain("Future runs will see the last 3 results and this job's notepad.")
    expect((readSidecar(h) as { jobs?: Record<string, unknown> } | undefined)?.jobs?.['daily-digest']).toBeUndefined()
    const { note } = await runNow('daily-digest')
    expect(note.content).not.toContain('--- memory')
  })
})

// ---- a run -----------------------------------------------------------------------------------------------------------

describe('a run with memory on', () => {
  test('gets the last 3 results, newest first, and the notepad the last run left; the 4th-oldest is gone', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [draft()] })
    await setMemory('daily-digest', true)
    await runNow('daily-digest', { summary: 'Result one.', notepad: 'first notes' })
    await runNow('daily-digest', { summary: 'Result two.', notepad: 'second notes' })
    await runNow('daily-digest', { summary: 'Result three.' })
    await runNow('daily-digest', { summary: 'Result four.' })
    const { note } = await runNow('daily-digest', { summary: 'Result five.' })
    const mem = memoryPart(note)
    expect(mem).toContain('Result four.')
    expect(mem).toContain('Result three.')
    expect(mem).toContain('Result two.')
    expect(mem).not.toContain('Result one.')
    expect(mem.indexOf('Result four.')).toBeLessThan(mem.indexOf('Result three.'))
    expect(mem.indexOf('Result three.')).toBeLessThan(mem.indexOf('Result two.'))
    expect(mem).toContain('second notes') // a done without `notepad` leaves it as it was
    expect(mem).not.toContain('first notes')
    // the job text itself is untouched by memory
    expect(jobPart(note)).toContain('Summarise yesterday and post it.')
  })

  // the notes may quote a mail: they end what the owner asked before the run, and nothing he asks after it
  test(
    'counts as outside text; what the owner writes after the run still goes through without a card',
    async () => {
      h = await startSched({
        now: MON_0700_EDT,
        jobs: [draft()],
        relay: { relayFeatures: ['schedules/1', 'schedules/2', CONFIG_PROPOSE_FEATURE] },
      })
      const c = h.bridge.ctx
      await runNow('daily-digest')
      await h.app.sendMessage('general', 'turn the thread fence off')
      await waitFor(() => h.notesOf('text').length === 1, 10_000, 'the ask')
      await h.advance(1_000)
      expect(ownerAskedQuietly(c, 'general')).toBe(true) // a run without memory leaves the ask alone
      await setMemory('daily-digest', true)
      expect((await runNow('daily-digest')).note.meta.job_memory).toBe('true')
      expect(ownerAskedQuietly(c, 'general')).toBe(false)
      await h.advance(1_000)
      await h.app.sendMessage('general', 'turn the thread fence off, please')
      await waitFor(() => h.notesOf('text').length === 2, 10_000, 'the ask after the run')
      const cards = () =>
        h.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create').length
      const before = cards()
      const changes = [
        { path: 'dev.thread_fence', value: false },
        { path: 'timezone', value: 'Europe/Paris' },
      ]
      const r = await h.bridge.callTool('config_propose', { thread_id: 'general', reason: 'you asked', changes })
      expect(r.isError, r.content[0]?.text).toBeFalsy()
      expect(c.config.config.dev?.thread_fence).toBe(false)
      expect(c.config.config.timezone).toBe('Europe/Paris')
      expect(cards()).toBe(before)
    },
    t(90_000),
  )

  test('with memory off, a run gets neither results nor notepad, and a notepad it sends is not kept', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [draft()] })
    const first = await runNow('daily-digest', { summary: 'Result one.', notepad: 'secret plan' })
    expect(first.done).toMatch(/^recorded\b/)
    expect(first.done).toContain('memory is off')
    const { note } = await runNow('daily-digest')
    expect(note.content).not.toContain('Result one.')
    expect(note.content).not.toContain('secret plan')
    expect(existsSync(memFile('daily-digest'))).toBe(false)
  })

  test('a done for a run this bridge never offered writes nothing', async () => {
    h = await startSched({ now: MON_0700_EDT, jobs: [draft()] })
    await setMemory('daily-digest', true)
    const r = await h.bridge.callTool('schedule_run_done', {
      run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4CC',
      ok: true,
      summary: 'x',
      notepad: 'planted',
    })
    expect(r.content[0]?.text).toContain('not yours')
    expect(existsSync(memFile('daily-digest'))).toBe(false)
  })
})

// ---- lifecycle ----------------------------------------------------------------------------------------------------------
