// HB1b: no card ever offers an unreadable or unknown-kind heartbeat for approval. The rule sits in the one place every way of
// changing a job passes through (prepareCard): the agent's schedule_propose, the owner's schedule.patch frame, and an adopt.
// The bridge, relay and app frames are the real ones; Chronos is a replay of its recorded output.
import { afterEach, describe, expect, test } from 'bun:test'
import { HEARTBEAT_META_KEY, heartbeatConfigHashOf } from '@talos-app/protocol'
import { recordPass } from '../../src/heartbeat/tested.ts'
import { longTimeouts, type Req, type SchedHarness, startSched } from './harness.ts'
import { fixture, ReplayBox } from './replay-box.ts'

longTimeouts()

let h = undefined as unknown as SchedHarness
afterEach(async () => {
  await h?.stop()
  h = undefined as unknown as SchedHarness
})

const gh = { id: 'gh-main', kind: 'github', enabled: true, args: { repos: ['acme/widgets'] }, timeout_s: 30 }
const good = {
  schema: 'talos.heartbeat/1',
  mode: 'shadow',
  sources: [gh],
  mutes: [],
  wake_cap_per_day: 3,
  run_timeout_s: 120,
}
const SLOTS = ['09:45', '12:15', '14:45', '17:15']
const propose = (meta: unknown, over: Record<string, unknown> = {}) => ({
  op: 'create',
  thread_id: 'general',
  reason: 'a heartbeat',
  name: 'New Beat',
  when: { type: 'times', days: 'weekdays', times: SLOTS },
  meta,
  prompt: 'Check.\n',
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  ...over,
})
const V2 = { relayFeatures: ['schedules/1', 'schedules/2'] }
const start = (box: ReplayBox) => startSched({ box, relay: V2, now: box.now })
const createDraft = (meta: unknown, when: unknown = { type: 'times', days: 'weekdays', times: SLOTS }) => ({
  id: 'new-beat',
  name: 'New Beat',
  description: '',
  when,
  catchup_min: 60,
  enabled: true,
  runner: 'session',
  permissions: 'full',
  allowed_tools: [],
  model: null,
  notify: 'failure',
  thread_id: 'general',
  prompt: 'Check.\n',
  meta,
})

// Split from heartbeat-guard.test.ts (2026-11-29) so neither file runs into the 300 s per-file cap; same helpers, tests unchanged.

describe('R1-4: a heartbeat job has to run in the live session', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['runner headless', { runner: 'headless' }],
    ['permissions restricted', { permissions: 'restricted', allowed_tools: ['Read'] }],
  ]
  for (const [name, over] of cases) {
    test(`the agent tool refuses ${name}; Chronos is never asked`, async () => {
      const box = ReplayBox.times()
      h = await start(box)
      const r = await h.bridge.callTool('schedule_propose', propose({ [HEARTBEAT_META_KEY]: good }, over))
      expect(r.isError).toBe(true)
      expect(r.content[0]?.text).toContain('live session')
      expect(box.callsOf('validate')).toEqual([])
    })
    test(`the owner form frame refuses ${name}`, async () => {
      const box = ReplayBox.times()
      h = await start(box)
      const f = await h.app.patchSchedule(
        { op: 'create', draft: { ...createDraft({ [HEARTBEAT_META_KEY]: good }), ...over } },
        'general',
      )
      const e = await h.app.expectFrame('error', (r) => r.ref === f.id, { direction: 'in' })
      expect(e.code).toBe('schedule_invalid')
      expect(String(e.message) + JSON.stringify(e.fields)).toContain('live session')
    })
  }
  test('an update that moves a heartbeat job to headless is refused', async () => {
    const box = ReplayBox.times()
    const detail = fixture<{ schedule: Record<string, unknown> }>('chronos-0.4', 'detail-times-meta')
    detail.schedule.meta = { [HEARTBEAT_META_KEY]: good }
    detail.schedule.runner = 'session'
    detail.schedule.permissions = 'full'
    box.answer('detail', detail)
    h = await start(box)
    const r = await h.bridge.callTool('schedule_propose', {
      op: 'update',
      id: 'check-in',
      thread_id: 'general',
      reason: 'x',
      runner: 'headless',
    })
    expect(r.isError).toBe(true)
    expect(r.content[0]?.text).toContain('live session')
    expect(box.callsOf('validate')).toEqual([])
  })
  test('adopting a heartbeat that is a command job, or already headless, cannot be offered for approval', async () => {
    for (const bad of [{ kind: 'command' }, { runner: 'headless' }, { permissions: 'restricted' }]) {
      const box = ReplayBox.times()
      const detail = fixture<{ schedule: Record<string, unknown> & { content_hash: string } }>(
        'chronos-0.4',
        'detail-times-meta',
      )
      detail.schedule.meta = { [HEARTBEAT_META_KEY]: good }
      detail.schedule.runner = 'session'
      detail.schedule.permissions = 'full'
      Object.assign(detail.schedule, bad)
      box.answer('detail', detail)
      h = await start(box)
      const f = await h.app.patchSchedule(
        { op: 'adopt', id: 'check-in', content_hash: detail.schedule.content_hash },
        'general',
      )
      const e = await h.app.expectFrame('error', (r) => r.ref === (f as unknown as Req).id, { direction: 'in' })
      expect(e.code).toBe('schedule_invalid')
      expect(String(e.message) + JSON.stringify(e.fields)).toContain('live session')
      await h.stop()
      h = undefined as unknown as SchedHarness
    }
  })
  test('positive control: runner session with full permissions still reaches Chronos', async () => {
    const box = ReplayBox.times()
    const v = fixture<Record<string, unknown>>('chronos-0.4', 'validate-times-create')
    box.answer('validate', { ok: true, normalized: v.normalized, preview: v.preview, expected_etag: v.expected_etag })
    h = await start(box)
    recordPass(h.home, heartbeatConfigHashOf(good), h.clock.now())
    const r = await h.bridge.callTool(
      'schedule_propose',
      propose({ [HEARTBEAT_META_KEY]: good }, { result_thread_id: 'inbox' }),
    )
    expect(r.isError).toBeFalsy()
  })
})

// HB2 review R2-3: a heartbeat that is already headless or restricted must still be switchable off and movable.
describe('R2-3: turning off or moving a bad heartbeat is not blocked by the session guard', () => {
  const badJob = () => {
    const box = ReplayBox.times()
    const v = fixture<Record<string, unknown>>('chronos-0.4', 'validate-times-create')
    box.answer('validate', { ok: true, normalized: v.normalized, preview: v.preview, expected_etag: v.expected_etag })
    const detail = fixture<{ schedule: Record<string, unknown> }>('chronos-0.4', 'detail-times-meta')
    detail.schedule.meta = { [HEARTBEAT_META_KEY]: good }
    detail.schedule.runner = 'headless'
    detail.schedule.permissions = 'restricted'
    box.answer('detail', detail)
    return box
  }
  const update = (set: Record<string, unknown>) => ({
    op: 'update',
    id: 'check-in',
    thread_id: 'general',
    reason: 'x',
    ...set,
  })

  test('enabled:false, and a move to another thread, reach Chronos', async () => {
    // a move of the result thread is Talos-only and never reaches Chronos; switching off does
    for (const [set, validates] of [
      [{ enabled: false }, 1],
      [{ result_thread_id: 'inbox' }, 0],
    ] as const) {
      const box = badJob()
      h = await start(box)
      const r = await h.bridge.callTool('schedule_propose', update(set))
      expect(r.content[0]?.text ?? '').not.toContain('live session')
      expect(r.isError, r.content[0]?.text).toBeFalsy()
      expect(box.callsOf('validate')).toHaveLength(validates)
      await h.stop()
      h = undefined as unknown as SchedHarness
    }
  })
  test('anything that keeps it enabled still needs the guard: enabled:true, a new prompt, a new time', async () => {
    for (const set of [{ enabled: true }, { prompt: 'x\n' }, { enabled: false, name: 'Renamed' }]) {
      const box = badJob()
      h = await start(box)
      const r = await h.bridge.callTool('schedule_propose', update(set))
      expect(r.isError, JSON.stringify(set)).toBe(true)
      expect(r.content[0]?.text).toContain('live session')
      expect(box.callsOf('validate')).toEqual([])
      await h.stop()
      h = undefined as unknown as SchedHarness
    }
  })
})
