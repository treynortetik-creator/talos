// #2039: Restart scheduler is sent only when the relay lists the action; a Mac that stays silent gets plain words.
import { RESTART_SCHEDULER_ANSWER_MS, RESTART_SCHEDULER_FEATURE, SCHEDULES_FEATURE } from '@talos-app/protocol'
import { describe, expect, it, vi } from 'vitest'
import { NotSentError, TalosClientError } from '../../src/lib/client.ts'
import { initialSchedulesSlice, type SchedulesSlice } from '../../src/lib/schedulesClient.ts'
import { createSocketSchedules } from '../../src/lib/socketSchedules.ts'

function rig(over: { features?: string[]; relayFeatures?: string[]; online?: boolean } = {}) {
  let slice: SchedulesSlice = initialSchedulesSlice()
  const sent: Array<Record<string, unknown>> = []
  const listeners = new Map<string, Set<(f: Record<string, unknown>) => void>>()
  const online = new Set<() => void>()
  const d = {
    sendAndWait: vi.fn(async (frame: Record<string, unknown>, _waitMs?: number) => void sent.push(frame)),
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
    features: () => over.features ?? [SCHEDULES_FEATURE],
    relayFeatures: () => over.relayFeatures ?? [RESTART_SCHEDULER_FEATURE],
    macOnline: () => over.online ?? true,
    onOnline: (cb: () => void) => {
      online.add(cb)
      return () => void online.delete(cb)
    },
  }
  const c = createSocketSchedules(d as never)
  const emit = (type: string, f: Record<string, unknown>) => {
    for (const l of listeners.get(type) ?? []) l(f)
  }
  const reconnect = () => {
    for (const cb of [...online]) cb()
  }
  return { c, d, sent, emit, reconnect, slice: () => slice }
}

describe('restart_scheduler on the socket', () => {
  it('goes out when the relay lists it', async () => {
    const r = rig()
    await r.c.controlSchedule('restart_scheduler', null)
    expect(r.sent).toEqual([{ type: 'schedule.control', action: 'restart_scheduler', schedule_id: null }])
  })
  it('a Mac that is slow is not told to update: the restart may still land', async () => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(new TalosClientError('internal', 'timeout'))
    const e = await r.c.controlSchedule('restart_scheduler', null).catch((x) => x)
    expect(e).toBeInstanceOf(TalosClientError)
    expect(e.message).toMatch(/slow to answer.*may still/i)
    expect(e.message).not.toMatch(/update/i)
  })
  it('being offline keeps its offline words and is never "may still have worked"', async () => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(new NotSentError('internal', "You're offline."))
    const e = await r.c.controlSchedule('restart_scheduler', null).catch((x) => x)
    expect(e).toBeInstanceOf(NotSentError)
    expect(e.message).toBe("You're offline.")
    expect(e.message).not.toMatch(/still have worked/)
  })
  it('waits longer than the bridge needs for its three tool calls (3 x 6 s)', async () => {
    const r = rig()
    await r.c.controlSchedule('restart_scheduler', null)
    const ms = r.d.sendAndWait.mock.calls[0]?.[1] as number
    expect(ms).toBeGreaterThan(3 * 6_000)
    expect(ms).toBe(RESTART_SCHEDULER_ANSWER_MS)
  })
  it('other actions keep the schedules wait', async () => {
    const r = rig()
    await r.c.controlSchedule('pause_all', null)
    expect(r.d.sendAndWait.mock.calls[0]?.[1]).toBeUndefined()
  })
  it('a Mac that answers bad_frame (it does not know the action) is told, in words, to update', async () => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(new TalosClientError('bad_frame', 'That request is not valid.'))
    const e = await r.c.controlSchedule('restart_scheduler', null).catch((x) => x)
    expect(e).toBeInstanceOf(TalosClientError)
    expect(e.code).toBe('scheduler_unavailable')
    expect(e.message).toMatch(/Your Mac didn't answer.*update/)
  })
  it('bad_frame on another action is passed on as it is', async () => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(new TalosClientError('bad_frame', 'That request is not valid.'))
    await expect(r.c.controlSchedule('pause_all', null)).rejects.toThrow('That request is not valid.')
  })
  it('an older relay is told to update, and nothing is sent', async () => {
    const r = rig({ relayFeatures: [] })
    await expect(r.c.controlSchedule('restart_scheduler', null)).rejects.toThrow(/Update your Talos server/)
    expect(r.sent).toEqual([])
  })
  it('other actions are not gated', async () => {
    const r = rig({ relayFeatures: [] })
    await r.c.controlSchedule('pause_all', null)
    expect(r.sent).toHaveLength(1)
  })
})
