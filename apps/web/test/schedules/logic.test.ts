// Pure Schedules logic (docs/SCHEDULES.md S5): grouping, status words, the banner, the offline rule, the touched-fields set.
import { describe, expect, it } from 'vitest'
import {
  blankForm,
  draftFromForm,
  emptyKind,
  formFromSchedule,
  pickBanner,
  rowStatus,
  runNowAsk,
  slug,
  touchedSet,
} from '../../src/features/schedules/logic.ts'
import { base, baseJob, health, heldJob, job, NOW_MS, VARIANTS } from './variants.ts'

const TZ = 'America/New_York'
const st = (s = baseJob, o: { macOnline?: boolean; nowMs?: number } = {}) =>
  rowStatus(s, { nowMs: o.nowMs ?? NOW_MS, tz: TZ, macOnline: o.macOnline ?? true, agent: 'Nova' })

describe('status words (S5.2 table)', () => {
  it('ran / failed / running / waiting / stuck / missed / held / pending / paused', () => {
    const v = VARIANTS.healthy().schedules
    const byId = Object.fromEntries(v.map((s) => [s.id, s]))
    expect(st(byId['daily-summary'])).toMatchObject({ word: 'Ran', tone: 'ok', time: '7:31 AM' })
    expect(st(byId['weekly-review'])).toMatchObject({ word: 'Waiting for the agent', tone: 'warn' })
    expect(st(byId['nightly-sync'])).toMatchObject({ word: 'Background run stuck', tone: 'danger' })
    expect(st(byId['remind-me'])).toMatchObject({ word: 'Pending', tone: 'muted' })
    expect(
      st(job({ id: 'a-b', today: 'failed', last_run: { ds: '2026-10-05', status: 'failed', has_report: false } })),
    ).toMatchObject({ word: 'Failed', tone: 'danger' })
    expect(st(job({ id: 'a-b', today: 'running' }))).toMatchObject({ word: 'Running…', tone: 'accent', running: true })
    expect(st(job({ id: 'a-b', today: 'missed' }))).toMatchObject({ word: 'Missed', tone: 'warn' })
    expect(st(heldJob).word).toBe('On hold: changed outside the app')
    expect(st(job({ id: 'a-b', paused: true })).word).toBe('Paused')
  })
})

describe('banner (S5.5): worst first', () => {
  it('session_runner_conflict beats waiting-with-no-session', () => {
    const b = pickBanner(base, 'Nova')
    expect(b?.code).toBe('session_runner_conflict')
    expect(b?.text).toContain('session timers')
    expect(b?.fix?.[0]).toContain('talos-app schedules adopt')
  })
})

describe('empty and error states (S5.6)', () => {
  it('maps health and errors to a screen', () => {
    expect(emptyKind(VARIANTS.notInstalled(), null)).toBe('not_installed')
    expect(emptyKind(VARIANTS.oldChronos(), null)).toBe('old_chronos')
    expect(emptyKind(VARIANTS.off(), null)).toBe('off')
    expect(emptyKind(VARIANTS.empty(), null)).toBe('no_jobs')
    expect(emptyKind(VARIANTS.unreadable(), null)).toBe('unreadable')
    expect(emptyKind(VARIANTS.healthy(), null)).toBeNull()
    expect(emptyKind(null, 'no_answer')).toBe('no_answer')
    expect(emptyKind(VARIANTS.healthy(), 'update_app')).toBe('update_app')
    expect(emptyKind(VARIANTS.healthy(), 'update_mac')).toBe('update_mac')
  })
})

describe('run now confirm (S5.3)', () => {
  const h = base.health
  it('full permissions warns; ran today asks again; before the fire time says it counts', () => {
    expect(runNowAsk(baseJob, h, NOW_MS).lines[0]).toBe('Run Daily Digest now? It runs with full permissions.')
    const ran = job({
      id: 'a-b',
      today: 'ran',
      last_run: { ds: '2026-10-05', started_at: '2026-10-05T07:31:00-04:00', status: 'ok', has_report: false },
    })
    const a = runNowAsk(ran, h, NOW_MS)
    expect(a.again).toBe(true)
    expect(a.lines.join(' ')).toContain('It already ran today at 7:31 AM. Run again?')
    const before = job({ id: 'a-b', today: 'pending', next_run: '2026-10-05T09:00:00-04:00' })
    expect(runNowAsk(before, h, NOW_MS).lines.join(' ')).toContain(
      "This counts as today's run; the 9:00 AM run won't happen.",
    )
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
