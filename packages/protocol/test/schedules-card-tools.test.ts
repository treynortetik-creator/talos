// #1765: the review (adopt) card diffs the tools against the approved record, and #1762: a long tool list never pushes the card
// over the schema caps while the whole list stays bound into what the owner approves.
import { describe, expect, it } from 'vitest'
import {
  CAN_ACT_WORDS,
  Card,
  ChronosApproved,
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  type ScheduleApproved,
  type ScheduleChangeT,
  type ScheduleT,
  TOOLS_UNKNOWN_WARNING,
  WIDENED_WARNING,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const snap = (fixtures['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const daily = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const PROMPT = 'Read the notes folder and post a summary.\n'
const preview = { when_text: 'Weekdays at 7:30 AM', next_runs: ['2026-10-06T07:30:00-04:00'], tz: 'America/New_York' }
const APPROVED = ['Read(/home/alex/notes/**)', 'Bash(date)']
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
  const added = ['Edit(/home/alex/notes/**)', 'Bash(touch /home/alex/a)', 'Write(/home/alex/out.md)']
  const card = adopt(disk([...APPROVED, ...added]), was(APPROVED))
  const body = card.body ?? ''

  it('lists each added tool and still says the prompt is unchanged', () => {
    expect(body).toContain('Prompt: unchanged')
    for (const t of added) expect(body).toContain(`+ ${t}`)
    for (const t of APPROVED) expect(body).not.toContain(`+ ${t}`)
  })
  it('calls out Bash, Edit and Write as a widening, with the can-act words', () => {
    expect(body).toContain(`Wider than approved. ${CAN_ACT_WORDS} New: ${added.join(', ')}`)
    expect(body).not.toContain('Tools: unchanged')
  })
  it('is high risk and the card carries the reason as its warning', () => {
    expect(card.risk).toBe('high')
    expect(card.warning).toBe(WIDENED_WARNING)
    expect(Card.safeParse(card).success).toBe(true)
  })
  it('names dropped tools with a minus, and a drop alone is no widening', () => {
    const narrowed = adopt(disk(['Read(/home/alex/notes/**)']), was(APPROVED))
    expect(narrowed.body).toContain('- Bash(date)')
    expect(narrowed.body).not.toContain('Wider than approved')
    expect(narrowed.warning).toBeUndefined()
  })
  it('a new read-only tool is listed but is not called a widening', () => {
    const c = adopt(disk([...APPROVED, 'Grep']), was(APPROVED))
    expect(c.body).toContain('+ Grep')
    expect(c.body).not.toContain('Wider than approved')
    expect(c.warning).toBeUndefined()
  })
  it('the same tools say "Tools: unchanged"', () => {
    const c = adopt(disk([...APPROVED]), was(APPROVED))
    expect(c.body).toContain('Tools: unchanged')
    expect(c.warning).toBeUndefined()
  })
  it('a move from a list to full permissions is a widening too', () => {
    const c = adopt(disk([], 'full'), was(APPROVED))
    expect(c.body).toContain('Wider than approved: it now runs with full permissions.')
    expect(c.warning).toBeDefined()
  })
})

describe('a record that holds no tools (made before Chronos kept them)', () => {
  it('says the approved tools are unknown and lists every tool, never "unchanged"', () => {
    const c = adopt(disk([...APPROVED, 'Edit(/home/alex/notes/**)']), { prompt: PROMPT, guard: null })
    const body = c.body ?? ''
    expect(body).toContain('Approved tools: unknown')
    expect(body).toContain('Check every tool below.')
    for (const t of [...APPROVED, 'Edit(/home/alex/notes/**)']) expect(body).toContain(t)
    expect(body).not.toContain('Tools: unchanged')
    expect(body).not.toContain('Settings: unchanged')
    expect(c.risk).toBe('high')
  })
})

describe('a 1,000-character tool list keeps the card under the schema caps (#1762)', () => {
  const long = Array.from({ length: 25 }, (_, i) => `mcp__service${i}__do_something_long_${'x'.repeat(10)}`)
  const edited = (last: string) => [...long, last]
  it('is long enough to need the clip', () => {
    expect(long.join(', ').length).toBeGreaterThan(1000)
  })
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
  it('an update card parses, and a change to a tool past the clip changes the hash', () => {
    const cur = disk(long)
    const upd = (t: string) =>
      composeScheduleCard(
        { op: 'update', id: daily.id, base_etag: daily.etag, set: { allowed_tools: edited(t) } } as ScheduleChangeT,
        preview,
        null,
        opts(cur),
      )
    const a = upd('Bash(touch /home/alex/a)')
    expect(Card.safeParse(a).success).toBe(true)
    expect((a.destination.find((d) => d.label === 'As')?.value ?? '').length).toBeLessThanOrEqual(500)
    expect(a.payload_hash).not.toBe(upd('Bash(touch /home/alex/b)').payload_hash)
  })
  it('a create card parses too', () => {
    const c = composeScheduleCard(
      {
        op: 'create',
        draft: {
          id: 'big',
          name: 'Big',
          description: '',
          when: { type: 'daily', time: '09:00' },
          catchup_min: 60,
          enabled: true,
          runner: 'headless',
          permissions: 'restricted',
          allowed_tools: edited('Bash'),
          model: null,
          notify: 'failure',
          thread_id: null,
          prompt: 'Go.\n',
        },
      } as ScheduleChangeT,
      preview,
      null,
      { ...opts(daily), base: null },
    )
    expect(Card.safeParse(c).success).toBe(true)
  })
})

describe('command jobs on the review card (#1765 review)', () => {
  const cmd = { ...disk([], 'command'), kind: 'command' } as ScheduleT
  const LINE = 'Command: edited at the Mac (not shown here; review it at the Mac first)'
  it('a command job with tools on record still carries the command line, never only "Tools: unchanged"', () => {
    const c = adopt(cmd, was([], 'command'))
    expect(c.body).toContain('Tools: unchanged')
    expect(c.body).toContain(LINE)
  })
  it('a move from a tool list to a command is a widening with the command line, not a narrowing', () => {
    const c = adopt(cmd, was(APPROVED))
    expect(c.body).toContain('Wider than approved: it now runs a command')
    expect(c.body).toContain(LINE)
    expect(c.warning).toContain('Wider than approved')
  })
})

describe('a record with no tools, for a job that can act (#1765 review)', () => {
  const unknown: ScheduleApproved = { prompt: PROMPT, guard: null }
  it('warns when a current tool can run commands or change files', () => {
    expect(adopt(disk(['Read', 'Bash(date)']), unknown).warning).toBe(TOOLS_UNKNOWN_WARNING)
    expect(TOOLS_UNKNOWN_WARNING).toContain('not on record')
    expect(Card.safeParse(adopt(disk(['Edit']), unknown)).success).toBe(true)
  })
  it('does not warn for read-only tools', () => {
    expect(adopt(disk(['Read', 'Grep']), unknown).warning).toBeUndefined()
  })
  it('warns for a command job', () => {
    const cmd = { ...disk([], 'command'), kind: 'command' } as ScheduleT
    expect(adopt(cmd, unknown).warning).toContain('not on record')
  })
})

describe("the bridge's parse of Chronos's approved answer (#1765 review)", () => {
  const base = {
    content_hash: `sha256:${'a'.repeat(64)}`,
    prompt: 'P\n',
    guard: null,
    approved_at: '2026-10-05T07:45:00-04:00',
    via: 'api_apply',
  }
  it('takes the new keys', () => {
    const r = ChronosApproved.parse({ ...base, permissions: 'restricted', allowed_tools: ['Read'] })
    expect(r).toMatchObject({ permissions: 'restricted', allowed_tools: ['Read'] })
  })
  it('takes an old record without them', () => {
    expect(ChronosApproved.safeParse(base).success).toBe(true)
  })
  it('drops a malformed value instead of refusing the record', () => {
    const r = ChronosApproved.parse({ ...base, permissions: 'root', allowed_tools: 'Bash' })
    expect(r?.permissions).toBeUndefined()
    expect(r?.allowed_tools).toBeUndefined()
  })
  it('still refuses an unknown key', () => {
    expect(ChronosApproved.safeParse({ ...base, surprise: 1 }).success).toBe(false)
  })
})

describe('a tool list cut by the display clip is not read as unchanged (#1770)', () => {
  const many = Array.from({ length: 200 }, (_, i) => `Read(/n/${i})`)
  it('says the list was cut and warns, when the on-disk list fills the clip', () => {
    const card = adopt(disk(many), was(many))
    const body = card.body ?? ''
    expect(body).not.toContain('Tools: unchanged')
    expect(body).toContain('Tool list cut')
    expect(card.warning).toBe(WIDENED_WARNING)
  })
})
