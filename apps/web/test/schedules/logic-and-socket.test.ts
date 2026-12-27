import {
  HEARTBEAT_FEATURE,
  HEARTBEAT_META_KEY,
  HEARTBEAT_TEST_WAIT_MS,
  newUlid,
  RESTART_SCHEDULER_FEATURE,
  SCHEDULES_FEATURE,
  ScheduleChange,
  TAKE_OVER_FEATURE,
} from '@talos-app/protocol'
import { describe, expect, it, vi } from 'vitest'
import { healthRows } from '../../src/features/health/rows.ts'
import {
  argvWords,
  blankSetup,
  configFromSetup,
  draftFromSetup,
  envWords,
  heartbeatView,
  metaWithMutes,
  newMute,
  outcomeOfRun,
  quoteWord,
} from '../../src/features/schedules/heartbeat/logic.ts'
import {
  blankForm,
  draftFromForm,
  emptyKind,
  formFromSchedule,
  groupByThread,
  type JobFilter,
  nextJob,
  organize,
  pickBanner,
  rowStatus,
  runNowAsk,
  slug,
  touchedSet,
} from '../../src/features/schedules/logic.ts'
import { abandonRefresh, refreshSchedules } from '../../src/features/schedules/sync.ts'
import { TalosClientError } from '../../src/lib/client.ts'
import { initialSchedulesSlice, type SchedulesSlice } from '../../src/lib/schedulesClient.ts'
import { createSocketSchedules, NO_ANSWER_MS } from '../../src/lib/socketSchedules.ts'
import { setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'
import { base, baseJob, hbConfig, hbJob, health, heldJob, job, NOW_MS, snap, VARIANTS } from './variants.ts'

// Pure Heartbeat logic for the Schedules tab (HB5): outcome words, report lines, the job's config, mutes and setup.
describe('heartbeat logic', () => {
  const run = (status: string, summary?: string) => ({ status, ...(summary !== undefined ? { summary } : {}) }) as never

  describe('outcomeOfRun', () => {
    it('a run that did not finish OK is never a quiet outcome, whatever its summary says', () => {
      for (const status of ['failed', 'timed_out', 'launch_stalled'])
        expect(outcomeOfRun(run(status, 'Nothing new'))).toMatchObject({ key: 'failed', tone: 'danger' })
      expect(outcomeOfRun(run('session_ended', 'Nothing new')).word).not.toBe('Nothing new')
    })
  })

  it('words from a newer Mac are Unknown, never good news, and a newer source makes the page read-only', () => {
    expect(outcomeOfRun({ status: 'ok', summary: 'Reticulating splines' }).word).toBe('Unknown')
    const config = { ...hbConfig(), sources: [...hbConfig().sources, { id: 'cal', kind: 'calendar-v9' }] }
    expect(heartbeatView({ meta: { [HEARTBEAT_META_KEY]: config } } as never)).toMatchObject({ exact: false })
  })

  it('a mute with a key covers that item only; with no key, the whole source', () => {
    expect(newMute('github', ' k ', 1, 0)).toMatchObject({ key: 'k' })
    expect(newMute('github', '  ', 7, 0)).toEqual({ source: 'github', until: '1970-01-08T00:00:00.000Z' })
  })

  describe('metaWithMutes', () => {
    it('replaces only the mutes and keeps every other key, inside and beside the heartbeat', () => {
      const j = hbJob({ meta: { keep: { me: 1 }, [HEARTBEAT_META_KEY]: hbConfig() } as never })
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

  describe('setup', () => {
    const ok = () => ({ ...blankSetup(), threadId: 'heartbeat' })

    it('builds a valid config and a draft that is a valid create change, in shadow, with its own thread', () => {
      const b = configFromSetup(ok())
      expect(b.ok).toBe(true)
      if (!b.ok) return
      expect(b.config.mode).toBe('shadow')
      const draft = draftFromSetup(ok(), b.config, b.times, 'heartbeat')
      expect(draft.thread_id).toBe('heartbeat')
      expect(draft.runner).toBe('session')
      expect(ScheduleChange.safeParse({ op: 'create', draft }).success).toBe(true)
    })
  })
})

// Review round 1 on HB5: escaping on the detail page, the setup prompt, and the thread picker.
describe('heartbeat review', () => {
  describe('R1-1: text from a config is shown escaped on the detail page', () => {
    it('an argv item, a cwd and an env value with a bidi or zero-width character show the visible marker', () => {
      expect(argvWords(['/bin/x', 'a‮b', 'c​d'])).toEqual(['"/bin/x"', '"a⟦U+202E⟧b"', '"c⟦U+200B⟧d"'])
      expect(quoteWord('/home/alex/⁦x')).toBe('"/home/alex/⟦U+2066⟧x"')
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

// The socket client's testHeartbeat (HB5): the gate on both ends' features, what goes on the wire, the 200 s wait, and that a
// failed test never turns the whole list into an error page.
describe('heartbeat socket', () => {
  function rig(over: { features?: string[]; relayFeatures?: string[]; online?: boolean } = {}) {
    let slice: SchedulesSlice = initialSchedulesSlice()
    const sent: Array<Record<string, unknown>> = []
    const listeners = new Map<string, Set<(f: Record<string, unknown>) => void>>()
    const online = new Set<() => void>()
    const d = {
      sendAndWait: vi.fn(async (frame: Record<string, unknown>) => void sent.push(frame)),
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
      features: () => over.features ?? [SCHEDULES_FEATURE, HEARTBEAT_FEATURE],
      relayFeatures: () => over.relayFeatures ?? [HEARTBEAT_FEATURE],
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

  describe('testHeartbeat on the socket', () => {
    it('sends a frame the relay schema accepts, and resolves on the result with the same request_id', async () => {
      const r = rig()
      const p = r.c.testHeartbeat(hbConfig(), { windowH: 24, withAgent: false })
      await vi.waitFor(() => expect(r.sent).toHaveLength(1))
      const f = r.sent[0] as Record<string, unknown>
      expect(f).toMatchObject({ type: 'heartbeat.test', window_h: 24, with_agent: false })
      r.emit('heartbeat.test_result', { request_id: newUlid(), result: { wrong: true } }) // another request: ignored
      r.emit('heartbeat.test_result', { request_id: f.request_id, result: { ok: 1 } })
      await expect(p).resolves.toEqual({ ok: 1 })
    })

    it('offline is mac_offline and sends nothing', async () => {
      const r = rig({ online: false })
      await expect(r.c.testHeartbeat(hbConfig(), { windowH: 24, withAgent: false })).rejects.toMatchObject({
        code: 'mac_offline',
      })
      expect(r.sent).toHaveLength(0)
    })

    it('waits past the ordinary 20 s for a slow test, then gives up at 200 s without poisoning the list', async () => {
      vi.useFakeTimers()
      try {
        const r = rig()
        const p = r.c.testHeartbeat(hbConfig(), { windowH: 24, withAgent: false }).catch((e: unknown) => e)
        await vi.advanceTimersByTimeAsync(NO_ANSWER_MS + 1)
        expect(r.slice().status).not.toBe('error')
        await vi.advanceTimersByTimeAsync(HEARTBEAT_TEST_WAIT_MS)
        const e = await p
        expect(e).toBeInstanceOf(TalosClientError)
        expect((e as Error).message).toBe('no_answer')
        expect(r.slice().status).not.toBe('error')
        expect(r.slice().error).toBeNull()
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

// Pure Schedules logic (docs/SCHEDULES.md S5): grouping, status words, the banner, the offline rule, the touched-fields set.
describe('logic', () => {
  const TZ = 'America/New_York'
  const st = (s = baseJob, o: { macOnline?: boolean; nowMs?: number } = {}) =>
    rowStatus(s, { nowMs: o.nowMs ?? NOW_MS, tz: TZ, macOnline: o.macOnline ?? true, agent: 'Nova' })

  describe('status words (S5.2 table)', () => {
    it('a job that failed, is stuck, was missed or is held never looks like one that ran', () => {
      const v = VARIANTS.healthy().schedules
      const byId = Object.fromEntries(v.map((s) => [s.id, s]))
      expect(st(byId['daily-summary'])).toMatchObject({ tone: 'ok', time: '7:31 AM' })
      expect(st(byId['weekly-review'])).toMatchObject({ tone: 'warn' })
      expect(st(byId['nightly-sync'])).toMatchObject({ word: 'Background run stuck', tone: 'danger' })
      expect(st(byId['remind-me'])).toMatchObject({ tone: 'muted' })
      expect(
        st(job({ id: 'a-b', today: 'failed', last_run: { ds: '2026-10-05', status: 'failed', has_report: false } })),
      ).toMatchObject({ word: 'Failed', tone: 'danger' })
      const cut = { status: 'session_ended', summary: 'Interrupted: moved.' } as never
      const ended = st(job({ id: 'a-b', today: 'failed', last_run: cut }))
      expect([ended.word, ended.tone]).toEqual(['Interrupted', 'muted'])
      expect(st(job({ id: 'a-b', today: 'running' }))).toMatchObject({ tone: 'accent', running: true })
      expect(st(job({ id: 'a-b', today: 'missed' }))).toMatchObject({ word: 'Missed', tone: 'warn' })
      expect(st(heldJob).word).toMatch(/hold/i)
      expect(st(job({ id: 'a-b', paused: true })).word).toMatch(/paused/i)
    })
  })

  it.each([
    ['not_installed', VARIANTS.notInstalled(), null],
    ['old_chronos', VARIANTS.oldChronos(), null],
    ['off', VARIANTS.off(), null],
    ['unreadable', VARIANTS.unreadable(), null],
    ['no_answer', null, 'no_answer'],
    ['update_app', VARIANTS.healthy(), 'update_app'],
    ['update_mac', VARIANTS.healthy(), 'update_mac'],
  ])('a page without the list says why: %s', (kind, s, error) => {
    expect(emptyKind(s, error)).toBe(kind)
  })

  describe('the list', () => {
    const threads = [
      { id: 'general', name: 'General' },
      { id: 'trip', name: 'Trip' },
      { id: 'garden', name: 'Garden' },
      { id: 'archived_one', name: 'Old plans', archived: true },
    ]
    const o = { threads, agent: 'Nova', defaultThread: 'general', runner: () => 'main' as const }

    it('Main stands first, and a job whose thread is archived or gone is under Main, never missing', () => {
      const all = VARIANTS.byThread()
      const g = groupByThread(all, NOW_MS, o)
      expect(g.map((x) => x.name)).toEqual(['Nova', 'Trip', 'Garden'])
      expect(g.flatMap((x) => x.rows)).toHaveLength(all.schedules.length)
      expect(g[0]?.rows.map((r) => r.id)).toContain('gone-thread-job')
    })

    it('Failed shows only failed jobs, and a thread name finds the jobs of that thread', () => {
      const all = VARIANTS.organized()
      const ids = (filters: JobFilter[], query = '') =>
        organize(groupByThread(all, NOW_MS, o), {
          nowMs: NOW_MS,
          health: all.health,
          filters: new Set(filters),
          query,
        }).flatMap((g) => g.rows.map((r) => r.id))
      expect(ids(['failed'])).toEqual(['water-plants'])
      expect(ids([], 'garden')).toEqual(['water-plants'])
    })

    it('a held job is never the next to run, not on the page and not in its group', () => {
      const held = job({ id: 'a-b', today: 'not_due', changed_outside: true, next_run: '2026-10-06T07:30:00-04:00' })
      const h = health()
      expect(nextJob([held], h, NOW_MS)).toBeNull()
      const groups = groupByThread(snap({ health: h, schedules: [held] }), NOW_MS, o)
      expect(organize(groups, { nowMs: NOW_MS, health: h, filters: new Set(), query: '' })[0]?.next).toBeNull()
    })
  })

  it('a scheduler that did not answer never reads as "not installed"', () => {
    const s = VARIANTS.empty()
    const issues = [
      { code: 'adapter_timeout', severity: 'warn', text: 'x', fix: null, schedule_id: null, since: s.as_of },
    ]
    expect(emptyKind({ ...s, health: { ...s.health, state: 'not_installed', issues } } as never, null)).toBe(
      'no_answer',
    )
  })

  describe('banner (S5.5): worst first', () => {
    it('session_runner_conflict beats waiting-with-no-session', () => {
      const b = pickBanner(base, 'Nova')
      expect(b?.code).toBe('session_runner_conflict')
      expect(b?.text).toContain('Another timer')
      expect(b?.fix?.[0]).toContain('talos-app schedules adopt')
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
    it('the sheet is only for a repeat, a replaced run or full permissions; anything else is one tap', () => {
      const plain = job({ id: 'a-b', permissions: 'restricted', today: 'pending', next_run: null })
      expect(runNowAsk(plain, h, NOW_MS).needsSheet).toBe(false)
      expect(runNowAsk({ ...plain, permissions: 'full' }, h, NOW_MS).needsSheet).toBe(true)
      const ran = job({
        id: 'a-b',
        permissions: 'restricted',
        today: 'ran',
        last_run: { ds: '2026-10-05', started_at: '2026-10-05T07:31:00-04:00', status: 'ok', has_report: false },
      })
      expect(runNowAsk(ran, h, NOW_MS).needsSheet).toBe(true)
      const before = job({
        id: 'a-b',
        permissions: 'restricted',
        today: 'pending',
        next_run: '2026-10-05T09:00:00-04:00',
      })
      expect(runNowAsk(before, h, NOW_MS).needsSheet).toBe(true)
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
    it('create builds a strict draft with a safe unique id', () => {
      expect(slug('Daily Digest!', new Set(['daily-digest']))).toBe('daily-digest-2')
      expect(slug('!!', new Set())).toMatch(/^[a-z0-9-]{2,40}$/)
      const f = {
        ...blankForm(null),
        name: ' Remind me ',
        prompt: 'Ping me.',
        kind: 'once' as const,
        onceDate: '2026-11-12',
        time: '15:00',
      }
      expect(draftFromForm(f, 'remind-me')).toMatchObject({
        id: 'remind-me',
        name: 'Remind me',
        when: { type: 'once', at: '2026-11-12T15:00' },
        runner: 'session',
        permissions: 'full',
        enabled: true,
        thread_id: null,
      })
      expect(draftFromForm({ ...f, kind: 'days', days: [] }, 'x-y')).toBeNull()
    })
  })
})

// #2039, #1629: Restart scheduler and Let Talos run my jobs are sent only when the relay lists the action; a Mac that stays silent
// gets plain words.
describe('restart gate', () => {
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
})

// The socket SchedulesClient (src/lib/socketSchedules.ts) against stub deps: gating, the protocol check, request/answer
// matching, the 20 s silence, and what goes on the wire.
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
      expect(r.sent[2]).toEqual({
        type: 'schedule.run_now',
        schedule_id: 'daily-digest',
        again: true,
        where: 'session',
      })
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
      [
        'the relay (bad_frame at the root)',
        new TalosClientError('bad_frame', 'invalid schedule.patch frame at (root)'),
      ],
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
})

// The Schedules list after the Mac drops mid-request (features/schedules/sync.ts). A `schedules.list` in flight when the bridge
// went away is never answered, only timed out; it used to stay the shared in-flight request, so every refresh after the Mac
// came back waited on it, and its late failure then marked a fresh list as an error.
describe('sync after drop', () => {
  /** A list call that waits until the test settles it. */
  function pending() {
    let settle!: (err?: Error) => void
    const p = new Promise<void>((resolve, reject) => {
      settle = (err) => (err ? reject(err) : resolve())
    })
    return { p, settle }
  }

  describe('refreshSchedules after the Mac drops', () => {
    it('a refresh when the Mac is back starts a new request at once, not the dead one', async () => {
      const client = setup()
      const first = pending()
      const second = pending()
      const calls = vi.fn().mockReturnValueOnce(first.p).mockReturnValueOnce(second.p)
      client.schedules.listSchedules = calls as never
      void refreshSchedules(client)
      void refreshSchedules(client) // shared while it runs
      expect(calls).toHaveBeenCalledTimes(1)
      abandonRefresh(client) // the Mac went away
      const again = refreshSchedules(client) // the Mac is back
      expect(calls).toHaveBeenCalledTimes(2)
      second.settle()
      await again
    })
  })
})

// A schedule row shows the last run's clock time beside "Ran" / "Failed" (`rowStatus` -> `StatusText`). When that run was on an
// EARLIER day (today is `pending` or `not_due`, so the row falls through to the last result), the time is still the bare clock
// time, so at 6:00 AM a daily 7:30 job reads "Ran 7:31 AM": a time that has not happened yet today. The row has to say which
// day, or not show a time. (`groupSchedules` already knows a last run can be from another day: it compares `last_run.ds` to today.)
// No timezone needed: the scheduler's zone is passed in.
describe('schedules row time from earlier day', () => {
  const TZ = 'Asia/Kolkata'
  // Kolkata has no DST: +05:30 all year. The times below are its wall clock.
  const NOW_MS = Date.parse('2026-10-28T06:00:00+05:30')
  const say = (s: ReturnType<typeof rowStatus>) => [s.word, s.time].filter(Boolean).join(' ')

  describe('a row whose last run was on an earlier day', () => {
    it('does not read as a run at a time that is still ahead today', () => {
      const daily = job({
        id: 'daily-summary',
        when: { type: 'daily', time: '07:30' },
        today: 'pending', // now < today's fire (S7.5)
        wait_reason: null,
        next_run: '2026-10-28T07:30:00+05:30',
        last_run: { ds: '2026-10-27', started_at: '2026-10-27T07:31:00+05:30', status: 'ok', has_report: false },
      })
      const st = rowStatus(daily, { nowMs: NOW_MS, tz: TZ, macOnline: true, agent: 'Nova' })
      // expected: "Pending", or "Ran yesterday 7:31 AM" / "Ran Oct 27, 7:31 AM": anything but a bare time from another day
      expect(say(st)).not.toBe('Ran 7:31 AM')
    })
  })
})

// Settings -> Health: "offline since 9:00 PM" and "up since 2:02 PM" are a bare clock time (`clockTime`), whatever the day. A Mac
// that went offline three days ago reads exactly like one that went offline this evening (the row is already red: > 12 h).
// The text compares two days at the same clock time, so it holds in any browser zone; run as written, or with TZ=Asia/Kolkata.
describe('health offline since earlier day', () => {
  const detail = (id: 'bridge' | 'relay', over: Parameters<typeof statusOf>[0]) =>
    healthRows(statusOf(over), { scheduler: undefined }).find((r) => r.id === id)?.detail

  describe('Health rows that name a past time', () => {
    it('a Mac offline for three days does not read the same as one offline for an hour', () => {
      // statusOf() is "now" = 2026-10-29T20:00Z
      const hourAgo = '2026-10-29T19:00:00.000Z'
      const threeDaysAgo = '2026-10-26T19:00:00.000Z'
      const recent = detail('bridge', { bridge: { online: false, last_seen: hourAgo, down_since: hourAgo } })
      const old = detail('bridge', { bridge: { online: false, last_seen: threeDaysAgo, down_since: threeDaysAgo } })
      expect(recent).toMatch(/^offline since /)
      // expected: the older one carries its day ("offline since Mon 12:00 PM", "offline 3 d")
      expect(old).not.toBe(recent)
    })
  })
})
