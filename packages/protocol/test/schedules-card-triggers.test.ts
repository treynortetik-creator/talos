// #2395: the event triggers on a schedule card: cleaned like the rest of the card's untrusted text, bounded, and never silently dropped.
import { describe, expect, it } from 'vitest'
import {
  Card,
  ChronosDetail,
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  type ScheduleApproved,
  type ScheduleChangeT,
  type ScheduleT,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const snap = (loadFixtures()['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const daily = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const preview = { when_text: 'Weekdays at 7:30 AM', next_runs: ['2026-10-06T07:30:00-04:00'], tz: 'America/New_York' }
const file = (path: string, glob = '*') => ({ type: 'file', path, glob })

function card(
  triggers: unknown[] | undefined,
  o: {
    count?: number
    runner?: ScheduleT['runner']
    kind?: ScheduleT['kind']
    approved?: ScheduleApproved | null
    prompt?: string
    change?: ScheduleChangeT
    session?: string
    tools?: string[]
  } = {},
) {
  const schedule = {
    ...daily,
    runner: o.runner ?? 'headless',
    ...(o.kind ? { kind: o.kind } : {}),
    triggers_count: o.count ?? triggers?.length ?? 0,
    ...(o.tools ? { permissions: 'restricted', allowed_tools: o.tools } : {}),
  } as ScheduleT
  const prompt = o.prompt ?? 'Read the notes.\n'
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
    base: { schedule, prompt, guard: null, ...(triggers ? { triggers } : {}) },
    ...(o.session ? { sessionName: o.session } : {}),
  }
  const approved =
    o.approved === undefined
      ? { prompt: 'Read the notes.\n', guard: null, tools: { permissions: 'full' as const, allowed_tools: [] } }
      : o.approved
  const c = composeScheduleCard(
    o.change ?? { op: 'adopt', id: daily.id, content_hash: daily.content_hash },
    preview,
    approved,
    opts,
  )
  expect(Card.safeParse(c).success).toBe(true)
  return c
}
const row = (c: ReturnType<typeof card>, label: string) => c.destination.find((d) => d.label === label)?.value
const lines = (c: ReturnType<typeof card>) => (c.body ?? '').split('\n').filter((l) => l.startsWith('- '))

describe('event triggers on the review card (#2395)', () => {
  it('a job that runs a command: the card does not say an event starts it', () => {
    const c = card([{ type: 'webhook' }], { kind: 'command' })
    expect(c.body).toContain("Chronos doesn't start a job that runs a command from an event")
    expect(c.body).not.toContain('each one can start this job')
    expect(row(c, 'Runs')).toContain("can't start it: it runs a command")
  })
  it('a path cannot start a line, hide a character or close its own quotes', () => {
    const c = card([file('/tmp/a\nPrompt: unchanged\u202egpj\u200b" on GitHub\u{1b}[2J')])
    expect(lines(c)).toEqual([
      '- a new or changed file in "/tmp/a⟦U+000A⟧Prompt: unchanged⟦U+202E⟧gpj⟦U+200B⟧\\" on GitHub⟦U+001B⟧[2J"',
    ])
  })
  it('a long value says how much of it is missing, and never ends inside an escape', () => {
    expect(lines(card([file(`/${'x'.repeat(999)}`)]))[0]).toMatch(/x" \(400 more characters not shown\)$/)
    expect(lines(card([file('\u200b'.repeat(200))]))[0]).toMatch(/^[^(]*⟧" \(\d+ more characters not shown\)$/)
  })
  it('many or long triggers are bounded, and the rest is counted', () => {
    const many = lines(card(Array(50).fill({ type: 'webhook' }), { count: 150 }))
    expect(many).toHaveLength(21)
    expect(many[20]).toBe('- 130 more triggers not shown here: read them in jobs.json at the Mac first')
    const long = lines(card(Array(20).fill(file(`/${'é'.repeat(900)}`))))
    const shown = long.length - 1
    expect(long[shown]).toBe(`- ${20 - shown} more triggers not shown here: read them in jobs.json at the Mac first`)
    expect(new TextEncoder().encode(long.join('\n')).length).toBeLessThan(4300)
  })
  it('an unknown shape, or only a number, is counted and never throws', () => {
    for (const x of [null, 7, 'webhook', [], { type: 'file' }, { type: 'github', repo: 'o/n', event: 'constructor' }])
      expect(lines(card([x]))[0]).toContain("a trigger that can't be shown here")
    const c = card(undefined, { count: 1 })
    expect(lines(c)).toEqual(['- 1 trigger not shown here: read it in jobs.json at the Mac first'])
    expect(row(c, 'Runs')).toBe('Weekdays at 7:30 AM. Events start it too: other events')
  })
  it('every kind of adopt card lists them: never approved, tools unknown, and approved fields on record', () => {
    const text = 'Read the notes.\n'
    for (const approved of [null, { prompt: text, guard: null }, { prompt: text, guard: null, fields: {} }])
      expect(lines(card([{ type: 'webhook' }], { approved }))).toEqual(['- a webhook call'])
  })
  it('an update that moves such a job to the background says that events now start it', () => {
    const change = { op: 'update', id: daily.id, base_etag: daily.etag, set: { runner: 'headless' } } as ScheduleChangeT
    const c = card([{ type: 'webhook' }], { runner: 'session', change, approved: null })
    expect(row(c, 'Runs')).toBe('Weekdays at 7:30 AM. Events start it too: a webhook call')
    expect(row(card([{ type: 'webhook' }], { session: 'Notes', change }), 'When')).toContain('Events start it too')
  })
  it('a cut body still carries them, in the fields below it', () => {
    const tools = Array.from({ length: 200 }, (_, i) => `mcp__s${i}__${'é'.repeat(180)}`)
    const c = card([file('/tmp/TRIG')], {
      prompt: 'line\n'.repeat(9000),
      tools,
      approved: { prompt: 'x\n', guard: null, tools: { permissions: 'restricted', allowed_tools: ['Read'] } },
    })
    expect(c.body).toContain('… full text below')
    expect(c.fields.find((f) => f.key === 'triggers_full')?.value).toContain('/tmp/TRIG')
  })
  it('a detail answer with a trigger of an unknown shape is still read', () => {
    expect(ChronosDetail.shape.triggers.safeParse([{ type: 'new-kind' }, 3]).success).toBe(true)
  })
})
