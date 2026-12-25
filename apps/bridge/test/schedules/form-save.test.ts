// "Save in my own schedule form" (`form_save` on the owner's signed schedule.patch): a create or an update from the form, no older
// than a tap on a card may wait, is applied at once and never makes a card the apps could show (no Approve button, no "needs
// you"). Nothing else can produce it: the field sits inside the device signature, so only the owner's device can set it, and
// every other way to reach the bridge still ends in a card to approve.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createDeviceKey, type ScheduleChangeT, signOwnerFrame } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { MAX_RESOLVE_AGE_MS } from '../../src/cards-ledger.ts'
import { draft, relayRoundTrip, type SchedHarness, settleSchedules, startSched } from './harness.ts'

// real Chronos processes: what longTimeouts() sets (60 s), written out so timing-lint can see it
setDefaultTimeout(t(60_000))

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const wireDraft = () => ({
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
})
const create = { op: 'create', draft: wireDraft() } as const

const jobs = (x: SchedHarness) => x.jobs()
const cardsSeen = (x: SchedHarness) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.frame.type === 'card.create')
const pendingCards = (x: SchedHarness) =>
  x.bridge.ctx.ledger.list('pending').filter((r) => r.binding.kind === 'schedule')

/** The owner's form, signed by the enrolled device, with the field. `ageMs` makes it that old when it was signed. */
const formSave = (x: SchedHarness, change: ScheduleChangeT | Record<string, unknown>, ageMs = 0) =>
  x.app.sendSchedule('schedule.patch', {
    change,
    thread_id: 'general',
    form_save: true,
    ...(ageMs > 0 ? { ts: new Date(x.clock.now() - ageMs).toISOString(), keep_ts: true } : {}),
  })

describe('Save in the schedule form applies at once, with no card', () => {
  test('a create: the ack says applied, the job is on disk, no card was ever sent, the ledger row is done', async () => {
    h = await startSched()
    const f = await formSave(h, create)
    const ack = await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in', timeoutMs: 10_000 })
    expect(ack.applied).toBe(true)
    expect(jobs(h).map((j) => j.id)).toEqual(['nightly-sync'])
    // nothing the relay could push or the apps could show as a card to approve
    expect(cardsSeen(h)).toHaveLength(0)
    expect(pendingCards(h)).toEqual([])
    const done = h.bridge.ctx.ledger.list('done').filter((r) => r.binding.kind === 'schedule')
    expect(done).toHaveLength(1)
    expect(done[0]?.actor).toBe('bridge')
  })

  test("without the field the owner's patch is a card to approve, as before (the Turn on sheet and the rest)", async () => {
    h = await startSched()
    const f = await h.app.patchSchedule(create, 'general')
    await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
    const ack = await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    expect(ack.applied).toBeUndefined()
    await settleSchedules(h, 300)
    expect(jobs(h)).toEqual([])
    expect(pendingCards(h)).toHaveLength(1)
  })

  test('an update applies with no tap and no card', async () => {
    h = await startSched({ jobs: [draft()] })
    const etag = jobs(h)[0]?.etag as string
    const f = await formSave(h, { op: 'update', id: 'daily-digest', base_etag: etag, set: { name: 'Morning Digest' } })
    const ack = await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in', timeoutMs: 10_000 })
    expect(ack.applied).toBe(true)
    expect(jobs(h).find((j) => j.id === 'daily-digest')?.name).toBe('Morning Digest')
    expect(cardsSeen(h)).toHaveLength(0)
  })

  test('the changed-meanwhile check stays: a stale revision is refused, nothing is written, no card is left', async () => {
    h = await startSched({ jobs: [draft()] })
    const f = await formSave(h, {
      op: 'update',
      id: 'daily-digest',
      base_etag: `sha256:${'a'.repeat(64)}`,
      set: { name: 'x' },
    })
    const err = await h.app.expectFrame('error', (e) => e.ref === f.id, { direction: 'in' })
    expect(err.code).toBe('schedule_conflict')
    expect(jobs(h).find((j) => j.id === 'daily-digest')?.name).not.toBe('x')
    expect(pendingCards(h)).toEqual([])
    expect(cardsSeen(h)).toHaveLength(0)
  })

  test('a delete marked as a form save still shows its card and writes nothing', async () => {
    h = await startSched({ jobs: [draft()] })
    const etag = jobs(h)[0]?.etag as string
    const f = await formSave(h, { op: 'delete', id: 'daily-digest', base_etag: etag })
    await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
    const ack = await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    expect(ack.applied).toBeUndefined()
    await settleSchedules(h, 300)
    expect(jobs(h).map((j) => j.id)).toEqual(['daily-digest'])
    expect(pendingCards(h)).toHaveLength(1)
  })
})

describe('how old a Save may be: the 10 minutes a tap on a card may wait', () => {
  test('a create just outside it keeps its card and applies nothing; the card then works', async () => {
    h = await startSched()
    const f = await formSave(h, create, MAX_RESOLVE_AGE_MS + 5_000)
    const cc = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
    const ack = await h.app.expectFrame('ack', (a) => a.ref === f.id, { direction: 'in' })
    expect(ack.applied).toBeUndefined()
    await settleSchedules(h, 300)
    expect(jobs(h)).toEqual([])
    // the card is the old flow's: approving it applies the same change
    const token = h.relay.mintStepup(`card:${cc.card.id}`)
    await h.app.resolveCard(cc.card, 'primary', cc.card.payload_hash, { stepup_token: token })
    await h.app.expectFrame('card.update', (u) => u.card_id === cc.card.id && u.state === 'done', {
      direction: 'in',
      timeoutMs: 10_000,
    })
    expect(jobs(h).map((j) => j.id)).toEqual(['nightly-sync'])
  })
})

describe("nothing but the owner's signed frame can produce it", () => {
  test('a frame without the field that the relay or anyone adds it to after signing fails the signature', async () => {
    h = await startSched()
    const signed = await h.app.sign({ ...mkFrame('schedule.patch'), change: create, thread_id: 'general' })
    h.relay.sendToBridge({ ...signed, form_save: true })
    const err = await h.relay.expectFrame('error', (e) => e.ref === signed.id, { direction: 'from_bridge' })
    expect(err.code).toBe('sig_invalid')
    await settleSchedules(h, 300)
    expect(jobs(h)).toEqual([])
    expect(cardsSeen(h)).toHaveLength(0)
  })

  test('an unsigned frame with the field is refused', async () => {
    h = await startSched()
    const raw = { ...mkFrame('schedule.patch'), change: create, thread_id: 'general', form_save: true }
    h.relay.sendToBridge(raw)
    await relayRoundTrip(h)
    await h.bridge.inbound?.schedQueue
    await settleSchedules(h, 500)
    expect(jobs(h)).toEqual([])
    expect(cardsSeen(h)).toHaveLength(0)
  })

  test('a frame signed by a key that is not an enrolled device, with the field, is refused', async () => {
    h = await startSched()
    const stranger = await createDeviceKey()
    const raw = await signOwnerFrame(
      {
        ...mkFrame('schedule.patch'),
        device_id: stranger.deviceId,
        change: create,
        thread_id: 'general',
        form_save: true,
      },
      stranger.privateKey,
    )
    h.relay.sendToBridge(raw)
    const err = await h.relay.expectFrame('error', (e) => e.ref === raw.id, { direction: 'from_bridge' })
    expect(err.code).toBe('sig_invalid')
    expect(jobs(h)).toEqual([])
    expect(cardsSeen(h)).toHaveLength(0)
  })

  test('a form save reports failure when it cannot persist the result thread', async () => {
    h = await startSched({ jobs: [draft()] })
    const { mkdirSync, existsSync, renameSync } = await import('node:fs')
    const { join } = await import('node:path')
    const path = join(h.home, 'schedules-meta.json')
    if (existsSync(path)) renameSync(path, path + '.previous')
    mkdirSync(path)
    const f = await formSave(h, {
      op: 'update',
      id: 'daily-digest',
      base_etag: jobs(h)[0]!.etag,
      set: { thread_id: 'inbox' },
    })
    const result = await Promise.race([
      h.app.expectFrame('ack', (a) => a.ref === f.id),
      h.app.expectFrame('error', (e) => e.ref === f.id),
    ])
    expect(h.bridge.ctx.schedules!.sidecar.threadOf('daily-digest')).toBeNull()
    expect(result.type === 'ack' && result.applied === true).toBe(false)
  })

  test('an older result-thread edit cannot overwrite a newer save', async () => {
    h = await startSched({ jobs: [draft()] })
    const id = 'daily-digest'
    const etag = jobs(h)[0]!.etag
    const save = (thread_id: string) => formSave(h, { op: 'update', id, base_etag: etag, set: { thread_id } })
    const newer = await save('inbox')
    expect((await h.app.expectFrame('ack', (a) => a.ref === newer.id)).applied).toBe(true)
    const sidecar = h.bridge.ctx.schedules!.sidecar
    expect(sidecar.threadOf(id)).toBe('inbox')
    const stale = await save('general')
    await Promise.race([
      h.app.expectFrame('ack', (a) => a.ref === stale.id),
      h.app.expectFrame('error', (e) => e.ref === stale.id),
    ])
    expect(sidecar.threadOf(id)).toBe('inbox')
  })
})
