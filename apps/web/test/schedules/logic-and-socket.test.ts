import { HEARTBEAT_META_KEY, quoteVisible, SCHEDULES_FEATURE } from '@talos-app/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  argvWords,
  blankSetup,
  configFromSetup,
  draftFromSetup,
  envWords,
  metaWithMutes,
} from '../../src/features/schedules/heartbeat/logic.ts'
import {
  formFromSchedule,
  groupByThread,
  nextJob,
  organize,
  rowStatus,
  runNowAsk,
  touchedSet,
} from '../../src/features/schedules/logic.ts'
import { initialSchedulesSlice, type SchedulesSlice } from '../../src/lib/schedulesClient.ts'
import { createSocketSchedules } from '../../src/lib/socketSchedules.ts'
import { base, baseJob, hbConfig, health, job, NOW_MS, snap } from './variants.ts'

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

// Review round 1 on HB5: escaping on the detail page, the setup prompt, and the thread picker.
describe('heartbeat review', () => {
  describe('R1-1: text from a config is shown escaped on the detail page', () => {
    it('an argv item, a cwd and an env value with a bidi or zero-width character show the visible marker', () => {
      expect(argvWords(['/bin/x', 'a‮b', 'c​d'])).toEqual(['"/bin/x"', '"a⟦U+202E⟧b"', '"c⟦U+200B⟧d"'])
      expect(quoteVisible('/home/alex/⁦x')).toBe('"/home/alex/⟦U+2066⟧x"')
      expect(envWords({ MODE: 'br‮ief', B: 'ok' })).toBe('MODE="br⟦U+202E⟧ief" B="ok"')
    })
  })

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
  const TZ = 'America/New_York'
  const st = (s = baseJob, o: { macOnline?: boolean; nowMs?: number } = {}) =>
    rowStatus(s, { nowMs: o.nowMs ?? NOW_MS, tz: TZ, macOnline: o.macOnline ?? true, agent: 'Nova' })

  it('flags missed runs and failures', () => {
    expect(st(job({ id: 'daily', today: 'missed' })).tone).toBe('warn')
    expect(
      st(job({ id: 'daily', today: 'failed', last_run: { ds: '2026-10-05', status: 'failed', has_report: false } }))
        .tone,
    ).toBe('danger')
  })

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
  })

  describe('run now confirm (S5.3)', () => {
    const h = base.health
    it('full permissions warns; ran today asks again; before the fire time says it counts', () => {
      expect(runNowAsk(baseJob, h, NOW_MS).lines[0]).toMatch(/full permissions/)
      const ran = job({
        id: 'a-b',
        today: 'ran',
        last_run: { ds: '2026-10-05', started_at: '2026-10-05T07:31:00-04:00', status: 'ok', has_report: false },
      })
      const a = runNowAsk(ran, h, NOW_MS)
      expect(a.again).toBe(true)
      expect(a.lines.join(' ')).toContain('It already ran today at 7:31 AM. Run again?')
      const before = job({ id: 'a-b', today: 'pending', next_run: '2026-10-05T09:00:00-04:00' })
      expect(runNowAsk(before, h, NOW_MS).lines.join(' ')).toMatch(/counts as today's run/)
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
