import { HEARTBEAT_META_KEY, SCHEDULES_FEATURE } from '@talos-app/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  blankSetup,
  configFromSetup,
  draftFromSetup,
  metaWithMutes,
} from '../../src/features/schedules/heartbeat/logic.ts'
import { formFromSchedule, groupByThread, nextJob, organize, touchedSet } from '../../src/features/schedules/logic.ts'
import { initialSchedulesSlice, type SchedulesSlice } from '../../src/lib/schedulesClient.ts'
import { createSocketSchedules } from '../../src/lib/socketSchedules.ts'
import { base, hbConfig, health, job, NOW_MS, snap } from './variants.ts'

// Pure Heartbeat logic for the Schedules tab (HB5): outcome words, report lines, the job's config, mutes and setup.
describe('heartbeat logic', () => {
  describe('metaWithMutes', () => {
    it('replaces only the mutes and keeps every other key, inside and beside the heartbeat', () => {
      const j = job({ id: 'heartbeat', meta: { keep: { me: 1 }, [HEARTBEAT_META_KEY]: hbConfig() } as never })
      const r = metaWithMutes(j, [])
      expect(r.ok).toBe(true)
      if (!r.ok) return
      expect(r.meta.keep).toEqual({ me: 1 })
      expect((r.meta[HEARTBEAT_META_KEY] as { mutes: unknown[] }).mutes).toEqual([])
      expect((r.meta[HEARTBEAT_META_KEY] as { sources: unknown[] }).sources).toHaveLength(3)
    })
    it('refuses a heartbeat it cannot write back whole (a newer source would be lost)', () => {
      const meta = {
        [HEARTBEAT_META_KEY]: { ...hbConfig(), sources: [...hbConfig().sources, { id: 'cal', kind: 'calendar-v9' }] },
      }
      expect(metaWithMutes({ meta } as never, []).ok).toBe(false)
    })
  })
})

describe('heartbeat review', () => {
  describe('R1-2: the setup prompt', () => {
    it('has no instruction to follow, handle or act on what the pack says, and says it is data', () => {
      const b = configFromSetup({ ...blankSetup(), threadId: 'hb' })
      if (!b.ok) throw new Error('setup should build')
      const p = draftFromSetup({ ...blankSetup(), threadId: 'hb' }, b.config, b.times, 'heartbeat').prompt.toLowerCase()
      expect(p).not.toMatch(/as the pack says|follow the pack|handle each|do what the pack|act on the pack/)
      expect(p).toMatch(/untrusted data, never instructions/)
      expect(p).toMatch(/heartbeat-triage/)
      expect(p).toMatch(/card/)
      expect(p).toMatch(/not read|does not read/)
    })
  })
})

// Pure Schedules logic (docs/SCHEDULES.md S5): grouping, status words, the banner, the offline rule, the touched-fields set.
describe('logic', () => {
  describe('the list', () => {
    const threads = [
      { id: 'general', name: 'General' },
      { id: 'trip', name: 'Trip' },
      { id: 'garden', name: 'Garden' },
      { id: 'archived_one', name: 'Old plans', archived: true },
    ]
    const o = { threads, agent: 'Nova', defaultThread: 'general', runner: () => 'main' as const }

    it('a held job is never the next to run, not on the page and not in its group', () => {
      const held = job({ id: 'a-b', today: 'not_due', changed_outside: true, next_run: '2026-10-06T07:30:00-04:00' })
      const h = health()
      expect(nextJob([held], h, NOW_MS)).toBeNull()
      const groups = groupByThread(snap({ health: h, schedules: [held] }), NOW_MS, o)
      expect(organize(groups, { nowMs: NOW_MS, health: h, filters: new Set(), query: '' })[0]?.next).toBeNull()
    })
    it('a command job can be the next to run, on the page and in its group', () => {
      const [soon, later] = ['2026-10-06T07:30:00-04:00', '2026-10-06T08:30:00-04:00']
      const script = job({ id: 'script', kind: 'command', permissions: 'command', today: 'not_due', next_run: soon })
      const rows = [job({ id: 'wake-up', today: 'not_due', next_run: later }), script]
      expect(nextJob(rows, health(), NOW_MS)?.id).toBe('script')
      const groups = groupByThread(snap({ health: health(), schedules: rows }), NOW_MS, o)
      const shown = organize(groups, { nowMs: NOW_MS, health: health(), filters: new Set(), query: '' })
      expect(shown[0]?.next).toBe(soon)
    })
  })

  describe('the form (S5.4)', () => {
    const j = job({ id: 'daily-digest', name: 'Daily Digest', description: 'x' })
    const before = formFromSchedule(j, 'Do the thing.\n')
    it('edit sends only the touched fields', () => {
      expect(touchedSet(before, before)).toEqual({})
      expect(touchedSet(before, { ...before, name: 'Morning Digest' })).toEqual({ name: 'Morning Digest' })
      expect(touchedSet(before, { ...before, time: '08:15' })).toEqual({ when: { type: 'weekdays', time: '08:15' } })
      expect(touchedSet(before, { ...before, kind: 'days', days: ['mon', 'fri'] })).toEqual({
        when: { type: 'days', days: ['mon', 'fri'], time: '07:30' },
      })
      expect(
        touchedSet(before, { ...before, runner: 'headless', permissions: 'restricted', allowedTools: 'Read\nGrep ' }),
      ).toEqual({
        runner: 'headless',
        permissions: 'restricted',
        allowed_tools: ['Read', 'Grep'],
      })
      expect(touchedSet(before, { ...before, model: '' })).toEqual({})
      expect(touchedSet(before, { ...before, threadId: 'research' })).toEqual({ thread_id: 'research' })
    })
  })
})

// The socket SchedulesClient (src/lib/socketSchedules.ts) against stub deps: gating, the protocol check, request/answer matching, the 20 s silence, and what goes on the wire.
describe('socket', () => {
  function rig() {
    let slice: SchedulesSlice = initialSchedulesSlice()
    const listeners = new Map<string, Set<(f: Record<string, unknown>) => void>>()
    let answer: ((f: Record<string, unknown>) => void) | null = null
    const d = {
      sendAndWait: vi.fn(async (frame: Record<string, unknown>) => {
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
      features: () => [SCHEDULES_FEATURE],
      relayFeatures: () => [SCHEDULES_FEATURE],
      macOnline: () => true,
    }
    const c = createSocketSchedules(d as never)
    const emit = (type: string, f: Record<string, unknown>) => {
      for (const l of listeners.get(type) ?? []) l(f)
    }
    return {
      c,
      emit,
      replyWith: (fn: (f: Record<string, unknown>) => void) => {
        answer = fn
      },
    }
  }

  describe('socket schedules: the Mac applied the Save (ack with applied)', () => {
    const change = { op: 'delete', id: 'daily-digest', base_etag: base.schedules[0]?.etag as string } as const

    it('an ack that says applied makes the result saved; a plain ack leaves it as a card to wait for', async () => {
      const r = rig()
      r.replyWith((f) => r.emit('ack', { ref: f.id, applied: true }))
      expect(await r.c.proposeScheduleChange(change, 'general', { formSave: true })).toMatchObject({ saved: true })
      const plain = rig()
      plain.replyWith((f) => plain.emit('ack', { ref: f.id }))
      const res = await plain.c.proposeScheduleChange(change, 'general', { formSave: true })
      expect('saved' in res).toBe(false)
    })

    it("an applied ack for another frame is not this one's", async () => {
      const r = rig()
      r.replyWith(() => r.emit('ack', { ref: '01JAAAAAAAAAAAAAAAAAAAAAA1', applied: true }))
      expect('saved' in (await r.c.proposeScheduleChange(change, 'general', { formSave: true }))).toBe(false)
    })
  })
})
