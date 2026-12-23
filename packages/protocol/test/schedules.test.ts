import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FRAME_TABLE } from '../src/frame-table.ts'
import { DIRECTION_TYPES, OWNER_FRAME_TYPES, parseFrame, ScheduleChange, ScheduleDraft } from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const SCHEDULE_OWNER = ['schedules.list', 'schedule.get', 'schedule.patch', 'schedule.run_now', 'schedule.control']
const SCHEDULE_FROM_BRIDGE = ['schedules.snapshot', 'schedule.detail', 'schedule.status']

const draft = {
  id: 'daily-digest',
  name: 'Daily Digest',
  description: 'Example job',
  when: { type: 'weekdays', time: '07:30' },
  catchup_min: 180,
  enabled: true,
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  model: null,
  notify: 'failure',
  thread_id: 'general',
  prompt: "Summarise yesterday's activity and post it.\n",
}

describe('ScheduleDraft (strict, no defaults, owner-editable fields only)', () => {
  it.each([
    ['permissions command', { permissions: 'command' }],
    ['when events', { when: { type: 'events' } }],
    ['runner both', { runner: 'both' }],
    ['a 17 KiB prompt', { prompt: 'x'.repeat(17 * 1024) }],
    ['an unknown field', { kind: 'claude' }],
    ['an empty prompt', { prompt: '' }],
    ['a C0 control in the prompt', { prompt: 'run\u0007 this' }],
    ['catch-up under 15', { catchup_min: 14 }],
    ['a missing field (no defaults)', { notify: undefined }],
  ])('rejects %s', (_name, patch) => {
    const d: Record<string, unknown> = { ...draft, ...patch }
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete d[k]
    expect(ScheduleDraft.safeParse(d).success).toBe(false)
  })
})

describe('ScheduleChange', () => {
  const etag = `sha256:${'1'.repeat(64)}`
  it('update holds only changed fields and never the id', () => {
    expect(
      ScheduleChange.safeParse({ op: 'update', id: 'daily-digest', base_etag: etag, set: { name: 'X' } }).success,
    ).toBe(true)
    expect(
      ScheduleChange.safeParse({ op: 'update', id: 'daily-digest', base_etag: etag, set: { id: 'other' } }).success,
    ).toBe(false)
    expect(
      ScheduleChange.safeParse({ op: 'update', id: 'daily-digest', base_etag: etag, set: { runner: 'both' } }).success,
    ).toBe(false)
  })
  it('delete and adopt carry their binding hash', () => {
    expect(ScheduleChange.safeParse({ op: 'delete', id: 'daily-digest', base_etag: etag }).success).toBe(true)
    expect(ScheduleChange.safeParse({ op: 'delete', id: 'daily-digest' }).success).toBe(false)
    expect(ScheduleChange.safeParse({ op: 'adopt', id: 'daily-digest', content_hash: etag }).success).toBe(true)
  })
})

describe('schedule frames (S2.2)', () => {
  it('owner schedule frames are owner frames, routed app -> relay -> bridge', () => {
    for (const t of SCHEDULE_OWNER) {
      expect(OWNER_FRAME_TYPES as readonly string[], t).toContain(t)
      expect(DIRECTION_TYPES.app_to_relay as readonly string[], t).toContain(t)
      expect(DIRECTION_TYPES.relay_to_bridge as readonly string[], t).toContain(t)
      expect(DIRECTION_TYPES.relay_to_app as readonly string[], t).not.toContain(t)
    }
  })
  it('bridge schedule frames are routed bridge -> relay -> app only', () => {
    for (const t of SCHEDULE_FROM_BRIDGE) {
      expect(DIRECTION_TYPES.bridge_to_relay as readonly string[], t).toContain(t)
      expect(DIRECTION_TYPES.relay_to_app as readonly string[], t).toContain(t)
      expect(DIRECTION_TYPES.app_to_relay as readonly string[], t).not.toContain(t)
    }
  })
  it('schedule.control needs a schedule id for pause, resume and disable, and none for the global actions', () => {
    const f = fixtures['schedule.control'] as Record<string, unknown>
    expect(parseFrame({ ...f, action: 'pause', schedule_id: null }).ok).toBe(false)
    expect(parseFrame({ ...f, action: 'disable', schedule_id: null }).ok).toBe(false)
    expect(parseFrame({ ...f, action: 'pause_all', schedule_id: null }).ok).toBe(true)
    expect(parseFrame({ ...f, action: 'retry_headless', schedule_id: 'daily-digest' }).ok).toBe(false)
    expect(parseFrame({ ...f, action: 'reboot', schedule_id: null }).ok).toBe(false)
    // #2039: Restart scheduler is a global action, signed by the owner like every other schedule.control
    expect(parseFrame({ ...f, action: 'restart_scheduler', schedule_id: null }).ok).toBe(true)
    expect(parseFrame({ ...f, action: 'restart_scheduler', schedule_id: 'daily-digest' }).ok).toBe(false)
    // #1629: so is Let Talos run my jobs
    expect(parseFrame({ ...f, action: 'take_over', schedule_id: null }).ok).toBe(true)
    expect(parseFrame({ ...f, action: 'take_over', schedule_id: 'daily-digest' }).ok).toBe(false)
    expect(FRAME_TABLE['schedule.control']).toMatchObject({ signed: 'owner' })
  })
  it('schedule.status carries ids and hashes only: no job name or prompt text (property over the goldens)', () => {
    const status = fixtures['schedule.status'] as { changed: Array<Record<string, unknown>> }
    const snap = fixtures['schedules.snapshot'] as {
      snapshot: { schedules: Array<{ name: string; prompt_preview: string; description: string }> }
    }
    expect(status.changed.length).toBeGreaterThan(0)
    const text = JSON.stringify(status)
    for (const s of snap.snapshot.schedules) {
      expect(text).not.toContain(s.name)
      expect(text).not.toContain(s.prompt_preview.trim())
      expect(text).not.toContain(s.description)
    }
    for (const c of status.changed) expect(Object.keys(c).sort()).toEqual(['etag', 'id', 'state_rev'])
    expect(parseFrame({ ...status, changed: [{ ...status.changed[0], name: 'Daily Digest' }] }).ok).toBe(false)
  })
})

describe('review fixes: protocol-first snapshot read, per-row Chronos parse, safe names', async () => {
  const { parseScheduleSnapshot, parseChronosSnapshot, scheduleFromChronos, ChronosJob } = await import(
    '../src/index.ts'
  )
  const fx = fixtures['schedules.snapshot'] as { snapshot: Record<string, unknown> }
  const threeJobs = () =>
    JSON.parse(
      readFileSync(
        join(__dirname, '..', '..', 'testkit', 'fixtures', 'chronos-0.3', 'snapshot-three-jobs.json'),
        'utf8',
      ),
    )

  it('a newer snapshot protocol is "update the app", never a bad frame (F10)', () => {
    const newer = { ...fx.snapshot, protocol: 2, some_new_field: true }
    expect(parseFrame({ ...fx, snapshot: newer }).ok).toBe(true)
    expect(parseScheduleSnapshot(newer)).toMatchObject({ ok: false, reason: 'update_app' })
    expect(parseScheduleSnapshot(fx.snapshot)).toMatchObject({ ok: true })
    expect(parseScheduleSnapshot({ ...fx.snapshot, schedules: 'x' })).toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('one bad row is one unreadable entry, the rest of the list survives (F1)', () => {
    const golden = threeJobs()
    const rows = [
      ...golden.schedules,
      { id: 'bad-time', error: 'time must be HH:MM, 24 hour' },
      { id: 'weird', name: 5 },
    ]
    const p = parseChronosSnapshot({ ...golden, schedules: rows })
    if (!p.ok) throw new Error(p.message)
    expect(p.jobs.map((j) => j.id)).toEqual(golden.schedules.map((j: { id: string }) => j.id))
    expect(p.unreadable.map((u) => u.id)).toEqual(['bad-time', 'weird'])
    expect(parseChronosSnapshot({ nope: 1 }).ok).toBe(false)
  })

  it('a job beyond the edit limits is shown read-only, clamped, with controls and bidi marks made safe (F1, F11)', () => {
    const golden = threeJobs()
    const job = ChronosJob.parse({
      ...golden.schedules[0],
      name: `line1\nline2‮${'n'.repeat(300)}`,
      catchup_min: 5000,
      allowed_tools: Array.from({ length: 250 }, (_, i) => `T${i}`),
    })
    const s = scheduleFromChronos(job, { thread_id: null, offerAgeS: null })
    expect(s.editable).toBe(false)
    expect(s.read_only_reason).toMatch(/Edit it at the Mac/)
    expect(s.name.length).toBeLessThanOrEqual(200)
    expect(s.name).not.toMatch(/[\n‮]/)
    expect(s.allowed_tools.length).toBe(200)
    expect(s.catchup_min).toBe(5000)
  })

  it('ScheduleDraft refuses control and bidi characters in the name and description (F11)', () => {
    expect(ScheduleDraft.safeParse({ ...draft, name: 'a‮b' }).success).toBe(false)
    expect(ScheduleDraft.safeParse({ ...draft, name: 'a\nb' }).success).toBe(false)
    expect(ScheduleDraft.safeParse({ ...draft, description: 'x⁦y' }).success).toBe(false)
    expect(ScheduleDraft.safeParse({ ...draft, name: 'Morning digest ☕' }).success).toBe(true)
  })
})

describe('a bare Bash in allowed_tools (#1781)', () => {
  const WORDS = 'Bash needs a command prefix, like Bash(echo:*)'
  it('a draft with a bare Bash is refused with the owner words, on allowed_tools', () => {
    const r = ScheduleDraft.safeParse({ ...draft, allowed_tools: ['Read', 'Bash'] })
    expect(r.success).toBe(false)
    const issue = r.error?.issues.find((i) => i.path[0] === 'allowed_tools')
    expect(issue?.message).toBe(WORDS)
  })
})
