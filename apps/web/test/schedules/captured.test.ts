// WP-S3 acceptance re-run with the REAL bridge's captures (WP-S1) in place of S0's fakes: every frame the real bridge
// sent must parse, render without a crash, and mean what the UI says; every frame the UI sends must have the shape
// the real bridge received.
import { Card, parseScheduleSnapshot, ScheduleCardPayload, ScheduleDetail } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { isAltered } from '../../src/features/cards/logic.ts'
import { emptyKind, groupSchedules, pickBanner, rowStatus, waitingOffline } from '../../src/features/schedules/logic.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { allFrames, cardUpdates, received } from './captured.ts'

describe('every real frame parses and renders', () => {
  const frames = allFrames()
  it('snapshots: protocol first, then the strict schema; logic never throws on any row', () => {
    let n = 0
    for (const { scenario, frame } of frames) {
      if (frame.type !== 'schedules.snapshot') continue
      n++
      const r = parseScheduleSnapshot(frame.snapshot)
      expect(r.ok, `${scenario}: ${JSON.stringify(r)}`).toBe(true)
      if (!r.ok) continue
      const s = r.snapshot
      groupSchedules(s, Date.parse(s.as_of))
      pickBanner(s, 'Nova')
      emptyKind(s, null)
      for (const j of s.schedules) {
        const st = rowStatus(j, { nowMs: Date.parse(s.as_of), tz: s.health.tz, macOnline: true, agent: 'Nova' })
        expect(st.word.length, `${scenario}/${j.id}`).toBeGreaterThan(0)
        waitingOffline(j, Date.parse(s.as_of), false)
      }
    }
    expect(n).toBeGreaterThanOrEqual(8)
  })
  it('details and cards parse; every schedule card is unaltered (its hash binds what it renders)', () => {
    let d = 0
    let c = 0
    for (const { scenario, frame } of frames) {
      if (frame.type === 'schedule.detail') {
        d++
        expect(ScheduleDetail.safeParse(frame.detail).success, scenario).toBe(true)
      }
      if (frame.type === 'card.create') {
        c++
        const card = Card.parse(frame.card)
        expect(ScheduleCardPayload.safeParse(card.payload).success, `${scenario}: payload`).toBe(true)
        expect(isAltered(card), `${scenario}: ${card.title}`).toBe(false)
      }
    }
    expect(d).toBeGreaterThan(0)
    expect(c).toBeGreaterThanOrEqual(6)
  })
})

describe('the card the real bridge mints for an update, a high-risk update, a delete and a create', () => {
  it('the conflict arrives as a failed card.update with the bridge words', () => {
    const upd = cardUpdates('16-apply-conflict').at(-1)
    expect(upd).toMatchObject({ state: 'failed' })
    expect(JSON.stringify(upd?.result)).toMatch(/changed on your Mac/)
  })
})

describe('the frames the UI sends have the shape the real bridge received', () => {
  const keys = (o: Record<string, unknown>) =>
    Object.keys(o)
      .filter((k) => !['v', 'id', 'ts', 'device_id', 'osig'].includes(k))
      .sort()
  const real = (type: string) => received().find((r) => r.frame.type === type)?.frame as Record<string, unknown>
  it('list, get, patch, run_now, control', async () => {
    const c = createFakeClient()
    const snap = await c.schedules.listSchedules()
    const job = snap.schedules[0]
    if (!job) throw new Error('no job')
    await c.schedules.getSchedule(job.id, null)
    await c.schedules.proposeScheduleChange(
      { op: 'update', id: job.id, base_etag: job.etag, set: { name: 'x' } },
      'general',
    )
    await c.schedules.runScheduleNow(job.id, { again: false, where: 'default' })
    await c.schedules.controlSchedule('pause', job.id)
    const mine = (t: string) => c.sent.find((f) => f.type === t) as Record<string, unknown>
    for (const t of ['schedules.list', 'schedule.get', 'schedule.patch', 'schedule.run_now', 'schedule.control']) {
      expect(real(t), `no capture of ${t}`).toBeDefined()
      expect(keys(mine(t)), t).toEqual(keys(real(t)))
    }
    expect(real('schedule.run_now')).toMatchObject({ again: false, where: 'default' })
  })
})
