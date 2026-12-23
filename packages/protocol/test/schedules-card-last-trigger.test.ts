// #2439: the review card of a job whose last event trigger was removed outside the app, whatever else the record holds.
import { describe, expect, it } from 'vitest'
import {
  Card,
  ChronosApproved,
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  type ScheduleApproved,
  type ScheduleT,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const snap = (loadFixtures()['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const daily = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const preview = { when_text: 'Weekdays at 7:30 AM', next_runs: ['2026-10-06T07:30:00-04:00'], tz: 'America/New_York' }
const GONE = 'This job no longer starts on events'

function card(
  approved: Partial<ScheduleApproved> | null,
  o: { left?: number; prompt?: string; session?: string; job?: Partial<ScheduleT> } = {},
) {
  const opts: ComposeScheduleCardOpts = {
    cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4CC',
    threadId: 'general',
    now: '2026-10-05T11:45:00.000Z',
    origin: 'chat',
    proposedBy: 'owner_form',
    agentName: 'Talos',
    expectedEtag: `sha256:${'2'.repeat(64)}`,
    clientRef: null,
    threadName: () => 'General',
    base: {
      schedule: { ...daily, runner: 'headless', ...o.job, triggers_count: o.left ?? 0 } as ScheduleT,
      prompt: o.prompt ?? 'Read.\n',
      guard: null,
    },
    ...(o.session ? { sessionName: o.session } : {}),
  }
  const c = composeScheduleCard(
    { op: 'adopt', id: daily.id, content_hash: daily.content_hash },
    preview,
    approved && { prompt: 'Read.\n', guard: null, ...approved },
    opts,
  )
  expect(Card.safeParse(c).success).toBe(true)
  return c
}
const bodyOf = (...a: Parameters<typeof card>) => card(...a).body ?? ''
const tools = { permissions: 'full' as const, allowed_tools: [] }

describe('the last event trigger was removed (#2439)', () => {
  it('is said whether or not the record holds the tools or the settings', () => {
    for (const x of [{}, { tools }, { fields: { permissions: 'full' as const } }])
      expect(bodyOf({ ...x, triggers_count: 2 }), JSON.stringify(x)).toContain(
        `${GONE}: the approved version had 2 event triggers`,
      )
  })
  it('is said on a card a thread session asked for, and stays above the cut of a very long prompt', () => {
    expect(bodyOf({ tools, triggers_count: 1 }, { session: 'Finance' })).toContain(GONE)
    expect(bodyOf({ tools, triggers_count: 1 }, { prompt: 'long line\n'.repeat(5000) })).toContain(GONE)
  })
  it('is not said when a trigger is left, when none is on record, or when the job was never approved', () => {
    expect(bodyOf({ tools, triggers_count: 2 }, { left: 1 })).not.toContain('no longer starts')
    expect(bodyOf({ tools })).not.toContain('no longer starts')
    expect(bodyOf(null)).not.toContain('no longer starts')
  })
  it('the record may hold the number; a bad one is dropped, never a refusal', () => {
    const rec = {
      content_hash: `sha256:${'1'.repeat(64)}`,
      prompt: 'x',
      guard: null,
      approved_at: '2026-10-05T07:00:00-04:00',
      via: 'ui',
    }
    expect(ChronosApproved.parse({ ...rec, triggers_count: 2 })?.triggers_count).toBe(2)
    for (const bad of [0, -1, 1.5, '2', true, null])
      expect(ChronosApproved.parse({ ...rec, triggers_count: bad })?.triggers_count, String(bad)).toBeUndefined()
  })
})
