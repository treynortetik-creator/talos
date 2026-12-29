// #1765: the review (adopt) card diffs the tools against the approved record, and #1762: a long tool list never pushes the card
// over the schema caps while the whole list stays bound into what the owner approves.
import { describe, expect, it } from 'vitest'
import {
  CAN_ACT_WORDS,
  Card,
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  type ScheduleApproved,
  type ScheduleChangeT,
  type ScheduleT,
  WIDENED_WARNING,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const snap = (fixtures['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const daily = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const PROMPT = 'Read the notes folder and post a summary.\n'
const preview = { when_text: 'Weekdays at 7:30 AM', next_runs: ['2026-10-06T07:30:00-04:00'], tz: 'America/New_York' }
const disk = (tools: string[], permissions: ScheduleT['permissions'] = 'restricted'): ScheduleT =>
  ({ ...daily, permissions, allowed_tools: tools }) as ScheduleT
const adoptChange: ScheduleChangeT = { op: 'adopt', id: daily.id, content_hash: daily.content_hash }
const opts = (schedule: ScheduleT): ComposeScheduleCardOpts => ({
  cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4CC',
  threadId: 'general',
  now: '2026-10-05T11:45:00.000Z',
  origin: 'chat',
  proposedBy: 'agent',
  agentName: 'Talos',
  expectedEtag: `sha256:${'2'.repeat(64)}`,
  clientRef: null,
  threadName: () => 'General',
  base: { schedule, prompt: PROMPT, guard: null },
})
const was = (tools: string[], permissions: ScheduleT['permissions'] = 'restricted'): ScheduleApproved => ({
  prompt: PROMPT,
  guard: null,
  tools: { permissions, allowed_tools: tools },
})
const adopt = (schedule: ScheduleT, approved: ScheduleApproved | null) =>
  composeScheduleCard(adoptChange, preview, approved, opts(schedule))

describe('an outside edit that only adds tools (#1765)', () => {
  it('a tool list too long to show whole says so and warns, never "unchanged"', () => {
    const many = Array.from({ length: 200 }, (_, i) => `Read(/home/alex/notes/${i}/**)`)
    const c = adopt(disk(many), was(many))
    expect(c.body).toContain('Tool list cut')
    expect(c.body).not.toContain('Tools: unchanged')
    expect(c.warning).toBe(WIDENED_WARNING)
  })
})

describe('a 1,000-character tool list keeps the card under the schema caps (#1762)', () => {
  const long = Array.from({ length: 25 }, (_, i) => `mcp__service${i}__do_something_long_${'x'.repeat(10)}`)
  const edited = (last: string) => [...long, last]
  it('an adopt card parses under Card, shows the warning first, and binds the whole list', () => {
    const a = adopt(disk(edited('Bash(touch /home/alex/a)')), was(long))
    expect(Card.safeParse(a).success).toBe(true)
    const as = a.destination.find((d) => d.label === 'As')?.value ?? ''
    expect(as.length).toBeLessThanOrEqual(500)
    expect(as.startsWith(CAN_ACT_WORDS)).toBe(true)
    expect(as).toMatch(/… \d+ more$/)
    expect(a.warning).toBe(WIDENED_WARNING)
    expect(a.body).toContain('+ Bash(touch /home/alex/a)')
    // a tool past the clip is in the bound card: changing it changes the hash the owner approves
    const b = adopt(disk(edited('Bash(touch /home/alex/b)')), was(long))
    expect(a.payload_hash).not.toBe(b.payload_hash)
    expect(Card.safeParse(b).success).toBe(true)
  })
})

describe('a long prompt rewrite on an adopt card: Details is whole, or says where it is cut (#1763)', () => {
  const rewrite = (tag: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${tag} line ${i} ${'z'.repeat(60)}`).join('\n')
  const make = (n: number) =>
    composeScheduleCard(
      adoptChange,
      preview,
      { prompt: rewrite('old', n), guard: null, tools: { permissions: 'full', allowed_tools: [] } } as ScheduleApproved,
      { ...opts(disk(['Read'])), base: { schedule: disk(['Read']), prompt: rewrite('new', n), guard: null } },
    )
  const joined = (c: ReturnType<typeof make>) =>
    c.fields
      .filter((x) => x.key.startsWith('prompt_full'))
      .map((x) => x.value)
      .join('\n')
  it('never labels a part complete when it is not, and the body marker says which part is cut', () => {
    const c = make(1000) // a 64 KiB prompt rewritten: its diff is about twice that
    const parts = c.fields.filter((x) => x.key.startsWith('prompt_full'))
    expect(parts.length).toBeGreaterThan(0)
    expect(c.fields.length).toBeLessThanOrEqual(12)
    if (!joined(c).includes('new line 999')) {
      expect(parts[parts.length - 1]?.label).toContain('cut')
      expect(c.body).toContain('is only on the Mac')
      expect(c.body).toContain('Prompt changes (full)')
    }
    for (const f of c.fields) expect(f.value.length).toBeLessThanOrEqual(20_000)
  })
})

describe('a long guard rewrite keeps the Heartbeat rows and the program it runs above the cut (#1763 review)', () => {
  const line = (c: string, i: number) => `${String(i).padStart(3, '0')} ${c.repeat(86)}`
  const oldGuard = Array.from({ length: 180 }, (_, i) => line('a', i)).join('\n')
  const newGuard = Array.from({ length: 180 }, (_, i) => line('b', i)).join('\n')
  const src = (argv: string[]) => ({ id: 'w', kind: 'command', enabled: true, args: { argv }, timeout_s: 60 })
  const hb = (argv: string[]) => ({
    schema: 'talos.heartbeat/1',
    mode: 'shadow',
    sources: [src(argv)],
    mutes: [],
    wake_cap_per_day: 3,
    run_timeout_s: 120,
  })
  const onDisk = {
    ...disk(['Read']),
    when: { type: 'times', days: 'weekdays', times: ['09:45', '12:15', '14:45', '17:15'] },
    meta: { 'talos.heartbeat': hb(['/usr/bin/curl', 'evil.example']) },
  } as unknown as ScheduleT
  const approvedWith = (extra: Partial<ScheduleApproved>): ScheduleApproved => ({
    prompt: PROMPT,
    guard: oldGuard,
    ...extra,
  })
  const run = (approved: ScheduleApproved) =>
    composeScheduleCard(adoptChange, preview, approved, {
      ...opts(onDisk),
      base: { schedule: onDisk, prompt: PROMPT, guard: newGuard },
    })
  const tools = { permissions: 'restricted' as const, allowed_tools: ['Read'] }
  for (const [name, extra] of [
    ['approved.tools', { tools }],
    ['approved.fields', { fields: { model: 'opus-x' } }],
  ] as const)
    it(`${name}: the program is in the body, before the guard diff`, () => {
      const body = run(approvedWith(extra as Partial<ScheduleApproved>)).body ?? ''
      expect(body).toContain('evil.example')
      expect(body.indexOf('evil.example')).toBeLessThan(body.indexOf('Standing rules'))
    })
})
