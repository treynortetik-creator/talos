// composeScheduleCard() (SCHEDULES S8.2, S9 N4): the whole schedule Card from its inputs, pure. Every S8.2 risk rule has
// a case here.
import { describe, expect, it } from 'vitest'
import {
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  type ScheduleChangeT,
  type ScheduleT,
  scheduleCardRisk,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const snap = (fixtures['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const base = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const ETAG = `sha256:${'2'.repeat(64)}`
const PROMPT = "Summarise yesterday's activity and post it.\n"
const preview = {
  when_text: 'Weekdays at 7:30 AM',
  next_runs: ['2026-10-06T07:30:00-04:00', '2026-10-07T07:30:00-04:00'],
  tz: 'America/New_York',
}
const opts = (o: Partial<ComposeScheduleCardOpts> = {}): ComposeScheduleCardOpts => ({
  cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4CC',
  threadId: 'general',
  now: '2026-10-05T11:45:00.000Z',
  origin: 'chat',
  proposedBy: 'agent',
  agentName: 'Talos',
  expectedEtag: ETAG,
  clientRef: null,
  threadName: (id) => (id === 'general' ? 'General' : id === null ? 'General (default)' : id),
  base: { schedule: base, prompt: PROMPT, guard: null },
  ...o,
})
const draft = {
  id: 'new-job',
  name: 'New Job',
  description: '',
  when: { type: 'daily', time: '09:00' },
  catchup_min: 60,
  enabled: true,
  runner: 'headless', // Chronos refuses restricted + session (review F12)
  permissions: 'restricted',
  allowed_tools: ['Read'],
  model: null,
  notify: 'failure',
  thread_id: null,
  prompt: 'Do the thing.\n',
} as const
const create: ScheduleChangeT = { op: 'create', draft: { ...draft, when: { ...draft.when }, allowed_tools: ['Read'] } }
const update = (set: Record<string, unknown>): ScheduleChangeT =>
  ({ op: 'update', id: base.id, base_etag: base.etag, set }) as ScheduleChangeT

describe('composeScheduleCard under trust mode', () => {
  it('without the flag the risk is the S8.2 rule; with it every schedule card is low', () => {
    expect(composeScheduleCard(create, preview, null, opts({ base: null })).risk).toBe('high')
    expect(composeScheduleCard(create, preview, null, opts({ base: null, trust: false })).risk).toBe('high')
    expect(composeScheduleCard(create, preview, null, opts({ base: null, trust: true })).risk).toBe('low')
  })
})

describe('scheduleCardRisk (S8.2)', () => {
  const b = { schedule: base, prompt: PROMPT, guard: null }
  it.each([
    ['turning a job on', { schedule: { ...base, enabled: false } }, { enabled: true }],
    ['changing the prompt', {}, { prompt: 'Other.\n' }],
    ['changing the model', {}, { model: 'opus' }],
    ['changing the runner', {}, { runner: 'headless' }],
    [
      'setting permissions to full',
      { schedule: { ...base, permissions: 'restricted', allowed_tools: ['Read'] } },
      { permissions: 'full' },
    ],
    [
      'adding an allowed tool',
      { schedule: { ...base, permissions: 'restricted', allowed_tools: ['Read'] } },
      { allowed_tools: ['Read', 'Bash'] },
    ],
  ])('update %s is high', (_n, over, set) => {
    expect(scheduleCardRisk(update(set), { ...b, ...over } as typeof b)).toBe('high')
  })
  it.each([
    ['rename', { name: 'Other' }],
    ['removing an allowed tool', { allowed_tools: [] }],
  ])('update %s is low', (_n, set) => {
    const restricted = { ...b, schedule: { ...base, permissions: 'restricted' as const, allowed_tools: ['Read'] } }
    expect(scheduleCardRisk(update(set), restricted)).toBe('low')
  })
  it('an update with no base to compare against is high (fail closed)', () => {
    expect(scheduleCardRisk(update({ name: 'x' }), null)).toBe('high')
  })
})
