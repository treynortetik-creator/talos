// HB1 on the bridge: what the real bridge does with the answers Chronos 0.4 really prints (times + meta). The Chronos
// side is a REPLAY of recorded CLI output (replay-box.ts, fixtures in packages/testkit/fixtures/chronos-0.4/); the bridge,
// the relay and the app frames are the real ones. Item numbers are HB1-TALOS-TOLERATES.md's.
import { afterEach, describe, expect, test } from 'bun:test'
import { SCHEDULES_FEATURE, SCHEDULES_FEATURE_V2, type ScheduleSnapshotT } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { longTimeouts, type Req, type SchedHarness, sleep, startSched, waitFor } from './harness.ts'
import { fixture, ReplayBox } from './replay-box.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const V2 = { relayFeatures: [SCHEDULES_FEATURE, SCHEDULES_FEATURE_V2] }

async function snapshotOf(x: SchedHarness, reads: string[] | null = [SCHEDULES_FEATURE_V2]) {
  const f = await x.app.listSchedules(reads)
  const s = await x.app.expectFrame('schedules.snapshot', (r) => r.request_id === (f as unknown as Req).request_id, {
    answerTo: f,
    direction: 'in',
    timeoutMs: 10_000,
  })
  return s.snapshot as ScheduleSnapshotT
}

const start = (box: ReplayBox, relay = V2) => startSched({ box, relay, now: box.now })

describe('rollout: the bridge sends a times/meta job to the app only when the relay lists schedules/2', () => {
  test('relay with schedules/2: the times job, its meta and its read-only reason arrive', async () => {
    h = await start(ReplayBox.times(), V2)
    const snap = await snapshotOf(h)
    const ci = snap.schedules.find((s) => s.id === 'check-in')
    expect(ci?.when).toEqual({ type: 'times', days: 'weekdays', times: ['09:45', '12:15', '14:45', '17:15'] })
    expect(ci?.meta).toEqual({ sources: ['inbox', 'tracker'], wake_limit: 3 })
    expect(ci?.editable).toBe(false)
    expect(snap.schedules.find((s) => s.id === 'mon-wed')?.when).toMatchObject({ type: 'times', days: ['mon', 'wed'] })
  })
})

describe('items 8 and 9: a plain job with a slot-shaped last run; missed on a slot key', () => {
  test('a missed times job is announced once a day, not once per slot', async () => {
    const box = ReplayBox.times('2026-10-05T23:00:00-04:00')
    const missed = fixture('chronos-0.4', 'snapshot-times-missed-superseded')
    box.answer('snapshot', missed)
    h = await start(box)
    await waitFor(
      () => Object.keys(h.bridge.ctx.schedules?.sidecar.all.notified ?? {}).length > 0,
      8000,
      'the missed notices',
    )
    const keysOf = () =>
      Object.keys(h.bridge.ctx.schedules?.sidecar.all.notified ?? {}).filter((k) => k.includes('|check-in|'))
    expect(keysOf()).toEqual(['fail|check-in|2026-10-05|missed']) // the date, not the 17:15 slot
    // the next slot of the same day goes missed too (another key, same date): no second notice
    const later = JSON.parse(JSON.stringify(missed))
    for (const s of later.schedules)
      if (s.id === 'check-in') Object.assign(s, { ds: '2026-10-05T2000', date_key: '2026-10-05T2000' })
    box.answer('snapshot', later)
    await h.bridge.ctx.schedules?.refresh(true)
    expect(keysOf()).toEqual(['fail|check-in|2026-10-05|missed'])
    expect(
      h.relay.frames.filter((r) => r.frame.type === 'message' && JSON.stringify(r.frame).includes('Check In')).length,
    ).toBeLessThanOrEqual(1)
  })
})

describe("Chronos's 15-minute floor at its three doors", () => {
  const draft14 = {
    id: 'beat-14',
    name: 'Beat 14',
    description: '',
    when: { type: 'times', days: 'weekdays', times: ['09:00', '09:14'] },
    catchup_min: 60,
    enabled: true,
    runner: 'headless',
    permissions: 'restricted',
    allowed_tools: ['Read'],
    model: null,
    notify: 'failure',
    thread_id: 'general',
    prompt: 'Check.\n',
  }
  test('1. the owner form: schedule.patch with a 14-minute gap is refused with the field path; Chronos is never asked', async () => {
    const box = ReplayBox.times()
    h = await start(box)
    // the relay checks frames with the same schema and turns a bad one away first: the app is told bad_frame
    const viaRelay = await h.app.patchSchedule({ op: 'create', draft: draft14 }, 'general')
    expect((await h.app.expectFrame('error', (r) => r.ref === viaRelay.id, { direction: 'in' })).code).toBe('bad_frame')
    // a frame that reaches the bridge anyway (signed, so it is the owner's) is answered schedule_invalid with the field path
    const f = await h.app.sign({
      ...mkFrame('schedule.patch'),
      change: { op: 'create', draft: draft14 },
      thread_id: 'general',
    })
    h.relay.sendToBridge(f)
    const e = await h.relay.expectFrame('error', (r) => r.ref === f.id, { direction: 'from_bridge' })
    expect(e.code).toBe('schedule_invalid')
    expect(JSON.stringify(e.fields)).toContain('15 minutes')
    expect(box.callsOf('validate')).toEqual([])
  })
})

describe('meta on the card the owner approves', () => {
  test('an update to a job with meta mints a card that shows the meta, unchanged, and binds the job it read', async () => {
    const box = ReplayBox.times()
    const detail = fixture('chronos-0.4', 'detail-times-meta')
    box.answer('detail', detail)
    h = await start(box)
    const etag = detail.schedule.etag
    box.answer('validate', {
      ok: true,
      normalized: { op: 'update', id: 'check-in', base_etag: etag, set: { name: 'Check In Now' } },
      preview: {
        when_text: 'Weekdays at 9:45 AM, 12:15 PM, 2:45 PM and 5:15 PM',
        next_runs: [],
        tz: 'America/New_York',
      },
      expected_etag: `sha256:${'3'.repeat(64)}`,
    })
    const f = await h.app.patchSchedule(
      { op: 'update', id: 'check-in', base_etag: etag, set: { name: 'Check In Now' } },
      'general',
    )
    const cc = await h.app.expectFrame('card.create', (c) => c.card.kind === 'schedule', { direction: 'in' })
    expect(f.id).toBeDefined()
    const body = String(cc.card.body)
    expect(body).toContain('Meta (approved with the job, unchanged):')
    expect(body).toContain('"wake_limit": 3')
    expect(body).toContain('Times: 4 a day: 09:45, 12:15, 14:45, 17:15 (weekdays)')
  })
})

void sleep

describe('R1-2: the agent tool can write a times job and meta', () => {
  test('a proposal with times and meta reaches Chronos as written', async () => {
    const box = ReplayBox.times()
    box.answer('validate', {
      ok: true,
      normalized: fixture('chronos-0.4', 'validate-times-create').normalized,
      preview: fixture('chronos-0.4', 'validate-times-create').preview,
      expected_etag: fixture('chronos-0.4', 'validate-times-create').expected_etag,
    })
    h = await start(box)
    const r = await h.bridge.callTool('schedule_propose', {
      op: 'create',
      thread_id: 'general',
      reason: 'a beat',
      name: 'New Times',
      when: { type: 'times', days: 'weekdays', times: ['09:45', '12:15', '14:45', '17:15'] },
      meta: { sources: ['inbox'] },
      prompt: 'Check.\n',
      runner: 'headless',
      permissions: 'restricted',
      allowed_tools: ['Read'],
    })
    expect(r.isError).toBeFalsy()
    const sent = JSON.parse(box.callsOf('validate')[0]?.stdin ?? '{}')
    expect(sent.draft.when.times).toHaveLength(4)
    expect(sent.draft.meta).toEqual({ sources: ['inbox'] })
  })
})
