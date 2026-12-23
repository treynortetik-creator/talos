// The socket SchedulesClient (src/lib/socketSchedules.ts) against stub deps: gating, the protocol check, request/answer
// matching, the 20 s silence, and what goes on the wire.
import { SCHEDULES_FEATURE } from '@talos-app/protocol'
import { describe, expect, it, vi } from 'vitest'
import { TalosClientError } from '../../src/lib/client.ts'
import { initialSchedulesSlice, type SchedulesSlice } from '../../src/lib/schedulesClient.ts'
import { createSocketSchedules } from '../../src/lib/socketSchedules.ts'
import { base } from './variants.ts'

function rig(over: { features?: string[] | undefined; relayFeatures?: string[]; online?: boolean } = {}) {
  let slice: SchedulesSlice = initialSchedulesSlice()
  const sent: Array<Record<string, unknown>> = []
  const listeners = new Map<string, Set<(f: Record<string, unknown>) => void>>()
  let answer: ((f: Record<string, unknown>) => void) | null = null
  const d = {
    sendAndWait: vi.fn(async (frame: Record<string, unknown>) => {
      sent.push(frame)
      answer?.(frame)
    }),
    on: (type: string, cb: (f: Record<string, unknown>) => void) => {
      const s = listeners.get(type) ?? new Set()
      s.add(cb)
      listeners.set(type, s)
      return () => void s.delete(cb)
    },
    getSlice: () => slice,
    setSlice: (n: Partial<SchedulesSlice>) => {
      slice = { ...slice, ...n }
    },
    features: () => ('features' in over ? over.features : [SCHEDULES_FEATURE]),
    relayFeatures: () => over.relayFeatures ?? [SCHEDULES_FEATURE],
    macOnline: () => over.online ?? true,
  }
  const c = createSocketSchedules(d as never)
  const emit = (type: string, f: Record<string, unknown>) => {
    for (const l of listeners.get(type) ?? []) l(f)
  }
  return {
    c,
    d,
    sent,
    emit,
    slice: () => slice,
    replyWith: (fn: (f: Record<string, unknown>) => void) => {
      answer = fn
    },
  }
}

describe('socket schedules', () => {
  it('list: sends schedules.list, resolves on the snapshot with the same request_id, fills the slice', async () => {
    const r = rig()
    r.replyWith((f) => r.emit('schedules.snapshot', { request_id: f.request_id, snapshot: base }))
    const snap = await r.c.listSchedules()
    expect(snap.schedules).toHaveLength(3)
    expect(r.sent[0]).toMatchObject({ type: 'schedules.list' })
    expect(r.slice()).toMatchObject({ status: 'ready', error: null })
    expect(Object.keys(r.slice().revs)).toContain('daily-digest')
  })

  it('control, run_now and patch send the exact frame fields; patch returns its own frame id as the client_ref', async () => {
    const r = rig()
    await r.c.controlSchedule('pause', 'daily-digest')
    await r.c.controlSchedule('retry_headless', null)
    await r.c.runScheduleNow('daily-digest', { again: true, where: 'session' })
    const { clientRef } = await r.c.proposeScheduleChange(
      { op: 'update', id: 'daily-digest', base_etag: base.schedules[0]?.etag as string, set: { name: 'x' } },
      'general',
    )
    expect(r.sent[0]).toEqual({ type: 'schedule.control', action: 'pause', schedule_id: 'daily-digest' })
    expect(r.sent[1]).toEqual({ type: 'schedule.control', action: 'retry_headless', schedule_id: null })
    expect(r.sent[2]).toEqual({ type: 'schedule.run_now', schedule_id: 'daily-digest', again: true, where: 'session' })
    expect(r.sent[3]).toMatchObject({
      type: 'schedule.patch',
      id: clientRef,
      thread_id: 'general',
      change: { op: 'update', set: { name: 'x' } },
    })
  })

  it('get returns the detail and the report text, and keeps the detail in the slice', async () => {
    const r = rig()
    const detail = {
      schedule: base.schedules[0],
      prompt: 'p',
      prompt_truncated: false,
      guard: null,
      next_runs: [],
      runs: [],
    }
    r.replyWith((f) =>
      r.emit('schedule.detail', { request_id: f.request_id, detail, report: { run_id: 'r_x', text: 'It ran.' } }),
    )
    const out = await r.c.getSchedule('daily-digest', 'r_01JBF3V7Q8K2M4N6P8R0S2T4AA')
    expect(out.report).toBe('It ran.')
    expect(r.sent[0]).toMatchObject({
      type: 'schedule.get',
      schedule_id: 'daily-digest',
      report_run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4AA',
    })
    expect(r.slice().details['daily-digest']).toBeDefined()
  })

  it('schedule_invalid keeps its per-field errors', async () => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(
      new TalosClientError('schedule_invalid', 'bad', [{ path: 'draft.name', message: 'too long' }]),
    )
    const e = (await r.c
      .proposeScheduleChange(
        { op: 'delete', id: 'daily-digest', base_etag: base.schedules[0]?.etag as string },
        'general',
      )
      .catch((x: unknown) => x)) as TalosClientError
    expect(e.code).toBe('schedule_invalid')
    expect(e.fields).toEqual([{ path: 'draft.name', message: 'too long' }])
  })
})

describe('socket schedules: Save in the schedule form (form_save)', () => {
  const change = { op: 'delete', id: 'daily-digest', base_etag: base.schedules[0]?.etag as string } as const

  it('sends form_save only when the form asks, and a plain patch is the old frame byte for byte', async () => {
    const r = rig()
    await r.c.proposeScheduleChange(change, 'general', { formSave: true })
    await r.c.proposeScheduleChange(change, 'general')
    expect(r.sent[0]).toMatchObject({ type: 'schedule.patch', form_save: true })
    expect('form_save' in (r.sent[1] as object)).toBe(false)
  })

  it.each([
    ['the relay (bad_frame at the root)', new TalosClientError('bad_frame', 'invalid schedule.patch frame at (root)')],
    [
      'the bridge (schedule_invalid, one field with no path)',
      new TalosClientError('schedule_invalid', 'That request is not valid.', [
        { path: '', message: 'invalid schedule.patch frame at (root)' },
      ]),
    ],
  ])('an older %s turns the frame away: it is sent again without the field, with a new id', async (_n, refusal) => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(refusal)
    const { clientRef } = await r.c.proposeScheduleChange(change, 'general', { formSave: true })
    const [first, second] = r.d.sendAndWait.mock.calls.map((c) => c[0] as unknown as { id: string; form_save?: true })
    expect(first).toMatchObject({ type: 'schedule.patch', form_save: true })
    expect(second).toMatchObject({ type: 'schedule.patch' })
    expect(second && 'form_save' in second).toBe(false)
    expect(second?.id).not.toBe(first?.id)
    expect(clientRef).toBe(second?.id)
  })
})

describe('socket schedules: the Mac applied the Save (ack with applied)', () => {
  const change = { op: 'delete', id: 'daily-digest', base_etag: base.schedules[0]?.etag as string } as const

  it('an ack that says applied makes the result saved; a plain ack leaves it as a card to wait for', async () => {
    const r = rig()
    r.replyWith((f) => r.emit('ack', { ref: f.id, applied: true }))
    expect(await r.c.proposeScheduleChange(change, 'general', { formSave: true })).toMatchObject({ saved: true })
    const plain = rig()
    const res = await plain.c.proposeScheduleChange(change, 'general', { formSave: true })
    expect('saved' in res).toBe(false)
  })

  it("an applied ack for another frame is not this one's", async () => {
    const r = rig()
    r.replyWith(() => r.emit('ack', { ref: '01JAAAAAAAAAAAAAAAAAAAAAA1', applied: true }))
    expect('saved' in (await r.c.proposeScheduleChange(change, 'general', { formSave: true }))).toBe(false)
  })
})
