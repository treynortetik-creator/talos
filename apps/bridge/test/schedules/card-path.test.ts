import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, ScheduleCardPayload, type ScheduleCardPayloadT, type ScheduleChangeT } from '@talos-app/protocol'
import { pushCardResolvePastRelay } from '../helpers.ts'
import { draft, longTimeouts, type SchedHarness, settleSchedules, startSched } from './harness.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const wireDraft = (over: Record<string, unknown> = {}) => ({
  id: 'nightly-sync',
  name: 'Nightly Sync',
  description: '',
  when: { type: 'weekdays', time: '22:00' },
  catchup_min: 120,
  enabled: true,
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  model: null,
  notify: 'failure',
  thread_id: 'inbox',
  prompt: 'Sync the notes folder.\n',
  ...over,
})

/** Sends schedule.patch from the app and returns the ack'd frame and the card the bridge minted. */
async function patch(x: SchedHarness, change: ScheduleChangeT | Record<string, unknown>, thread = 'general') {
  const f = await x.app.patchSchedule(change as Record<string, unknown>, thread)
  await x.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
  // the card for THIS request: the app opens the one whose client_ref is the patch's id
  const cc = await x.app.expectFrame(
    'card.create',
    (c) => c.card.kind === 'schedule' && (c.card.payload as { client_ref?: string } | undefined)?.client_ref === f.id,
    { direction: 'in' },
  )
  return { frame: f, card: cc.card as CardT, payload: ScheduleCardPayload.parse(cc.card.payload) }
}

async function approve(x: SchedHarness, card: CardT) {
  const token = x.relay.mintStepup(`card:${card.id}`)
  return x.app.resolveCard(card, 'primary', card.payload_hash, { stepup_token: token })
}

const jobsOnDisk = (x: SchedHarness) => x.jobs()

test('an approval that cannot be saved ends the schedule card failed, and no job is made', async () => {
  h = await startSched()
  const { card } = await patch(h, { op: 'create', draft: wireDraft() })
  const { ctx } = h.bridge
  rmSync(ctx.paths.approved, { recursive: true, force: true })
  writeFileSync(ctx.paths.approved, '') // a file where the folder goes: every write into it fails
  await approve(h, card)
  const upd = await h.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'failed', {
    direction: 'from_bridge',
  })
  expect(upd.result).toMatchObject({ ok: false, ran: false })
  expect(upd.result?.text).toContain("couldn't save your approval, so nothing ran")
  expect(ctx.ledger.get(card.id)?.state).toBe('failed')
  expect(ctx.store.kvKeys('schedule_card_proposer/')).toEqual([])
  expect(jobsOnDisk(h)).toEqual([])
})

describe('PRIMARY (S3.4: the bridge writes the approved change)', () => {
  test('create writes exactly the bound change: etag = expected_etag, thread_id only in the sidecar, agent told', async () => {
    h = await startSched({ real: true }) // the one case here on the real Chronos: its files are looked at
    const { card, payload } = await patch(h, { op: 'create', draft: wireDraft() })
    await approve(h, card)
    const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
      direction: 'in',
      timeoutMs: 10_000,
    })
    expect(upd.result?.ok).toBe(true)
    expect(upd.result?.text).toMatch(/^Saved\. Next run \w{3} /)
    const job = jobsOnDisk(h).find((j) => j.id === 'nightly-sync')
    expect(job?.etag).toBe(payload.expected_etag as string)
    // Talos-only: the thread never reaches Chronos's files
    expect(readFileSync(join(h.box.home, '.config', 'chronos', 'jobs.json'), 'utf8')).not.toContain('thread_id')
    expect(readFileSync(join(h.box.jobDir('nightly-sync'), 'prompt.md'), 'utf8')).toBe('Sync the notes folder.\n')
    const side = JSON.parse(readFileSync(join(h.home, 'schedules-meta.json'), 'utf8')) as {
      jobs: Record<string, { thread_id: string | null }>
    }
    expect(side.jobs['nightly-sync']?.thread_id).toBe('inbox')
    // the approved record was written by Chronos in the same step: the job is not held and not "changed outside"
    const snap = h.box.api<{ schedules: Array<{ id: string; changed_outside: boolean; today: string }> }>(['snapshot'])
    expect(snap.schedules.find((j) => j.id === 'nightly-sync')?.changed_outside).toBe(false)
    // the agent hears "nothing for you to do" (a system notice, not a card_action it must act on)
    await h.waitNotes(1)
    const note = h.notes.find((n) => n.content.includes(card.id))
    expect(note?.meta.kind).toBe('system')
    expect(note?.content).toContain('The bridge applied it')
    expect(note?.content).toContain('Nothing for you to do.')
    expect(h.notes.some((n) => n.meta.kind === 'card_action')).toBe(false)
    // and the app is told to refresh
    await h.app.expectFrame('schedule.status', (s) => s.changed.some((c) => c.id === 'nightly-sync'), {
      direction: 'in',
    })
  })

  test('a card for the result thread alone is refused too when the job changed after it was drawn', async () => {
    h = await startSched({ jobs: [draft()] })
    const etag = jobsOnDisk(h)[0]?.etag as string
    const { card } = await patch(h, { op: 'update', id: 'daily-digest', base_etag: etag, set: { thread_id: 'inbox' } })
    await h.change({ op: 'update', id: 'daily-digest', base_etag: etag, set: { catchup_min: 90 } })
    await approve(h, card)
    const upd = await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed')
    expect(upd.result?.text).toContain('The job changed on your Mac after this card was drawn.')
    expect(h.bridge.ctx.schedules?.sidecar.threadOf('daily-digest')).toBeNull()
  })

  test('PRIMARY twice: the second is card_not_pending and nothing is written twice', async () => {
    h = await startSched()
    const { card } = await patch(h, { op: 'create', draft: wireDraft() })
    await approve(h, card)
    await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', {
      direction: 'in',
      timeoutMs: 10_000,
    })
    const written = JSON.stringify(jobsOnDisk(h))
    // The relay stops a second tap itself (the relay contract has that case). This one goes straight to the Mac, so it is
    // the Mac's own ledger that has to refuse it.
    const again = await pushCardResolvePastRelay(h, card, card.payload_hash)
    const err = await h.relay.expectFrame('error', (e) => e.ref === again.id, { direction: 'from_bridge' })
    expect(err.code).toBe('card_not_pending')
    // the ledger's own state check refused it (a later guard in the same function says `lost_race` and would also pass the line above)
    await h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.reason === 'state_done', {
      direction: 'from_bridge',
    })
    expect(JSON.stringify(jobsOnDisk(h))).toBe(written)
  })

  test('a No applies nothing', async () => {
    h = await startSched()
    const { card } = await patch(h, { op: 'create', draft: wireDraft() })
    await h.app.resolveCard(card, 'kill', card.payload_hash)
    await h.app.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'done', { direction: 'in' })
    await h.bridge.ctx.schedules?.idle()
    expect(jobsOnDisk(h)).toEqual([])
  })

  test('an agent-minted generic card whose payload looks like a ScheduleChange applies nothing', async () => {
    h = await startSched()
    const payload: ScheduleCardPayloadT = {
      schema: 'talos.schedule-change/1',
      change: { op: 'create', draft: wireDraft() as never },
      expected_etag: null,
      proposed_by: 'agent',
      client_ref: null,
      preview: { when_text: 'Weekdays at 10:00 PM', next_runs: [], tz: 'America/New_York' },
    }
    const res = await h.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'decision',
      title: 'Totally a normal decision',
      primary_label: 'Approve',
      kill_label: 'Reject',
      risk: 'low',
      origin: 'chat',
      payload,
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    const created = await h.app.expectFrame('card.create', (c) => c.card.title.startsWith('Totally'), {
      direction: 'in',
    })
    await h.app.resolveCard(created.card, 'primary', created.card.payload_hash)
    await h.waitNotes(1)
    expect(h.notes[0]?.meta.kind).toBe('card_action') // the normal path: the agent is told, nothing is applied
    await settleSchedules(h, 300)
    expect(jobsOnDisk(h)).toEqual([])
  })
})
