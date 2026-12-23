// #2039, #1629: Restart scheduler and Let Talos run my jobs are sent only when the relay lists the action; a Mac that stays silent
// gets plain words.
import { RESTART_SCHEDULER_FEATURE, SCHEDULES_FEATURE, TAKE_OVER_FEATURE } from '@talos-app/protocol'
import { describe, expect, it, vi } from 'vitest'
import { TalosClientError } from '../../src/lib/client.ts'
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
    relayFeatures: () => over.relayFeatures ?? [RESTART_SCHEDULER_FEATURE, TAKE_OVER_FEATURE],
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

describe.each([
  { action: 'restart_scheduler', feature: RESTART_SCHEDULER_FEATURE, other: TAKE_OVER_FEATURE },
  { action: 'take_over', feature: TAKE_OVER_FEATURE, other: RESTART_SCHEDULER_FEATURE },
] as const)('$action on the socket', ({ action, feature, other }) => {
  it('goes out when the relay lists it', async () => {
    const r = rig({ relayFeatures: [feature] })
    await r.c.controlSchedule(action, null)
    expect(r.sent).toEqual([{ type: 'schedule.control', action, schedule_id: null }])
  })
  it('a Mac that is slow is not told to update: it may still have worked', async () => {
    const r = rig()
    r.d.sendAndWait.mockRejectedValueOnce(new TalosClientError('internal', 'timeout'))
    const e = await r.c.controlSchedule(action, null).catch((x) => x)
    expect(e).toBeInstanceOf(TalosClientError)
    expect(e.message).toMatch(/slow to answer.*may still/i)
    expect(e.message).not.toMatch(/update/i)
  })
})
