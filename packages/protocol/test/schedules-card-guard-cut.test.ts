// #2140: the review card's words about the standing rules follow Chronos's `guard_truncated`, and approved rules past the cut are
// never shown as removed.
import { describe, expect, it } from 'vitest'
import {
  Card,
  ChronosDetail,
  composeScheduleCard,
  type ScheduleApproved,
  ScheduleDetail,
  type ScheduleT,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const MAX = 16 * 1024
const snap = (loadFixtures()['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const job = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const PROMPT = 'Read the notes.\nPROMPT-TAIL\n'
const bytes = (s: string) => new TextEncoder().encode(s).length
const cutAt = (s: string, n = MAX) =>
  new TextDecoder().decode(new TextEncoder().encode(s).subarray(0, n), { stream: true })
const rule = (i: number) => `rule ${String(i).padStart(4, '0')} ${'r'.repeat(21)}\n` // 32 bytes
const rules = (n: number) => Array.from({ length: n }, (_, i) => rule(i)).join('')
const CUT = 'The standing rules are longer than 16 KiB'
const LEFT = 'Approved rules not matched in the first 16 KiB (removed, moved, or past the cut):'
const MAYBE = 'The standing rules are 16 KiB or longer'

const adopt = (
  guard: string | null,
  guard_truncated: boolean | undefined,
  approved: ScheduleApproved | null,
  prompt = PROMPT,
) => {
  const card = composeScheduleCard(
    { op: 'adopt', id: job.id, content_hash: job.content_hash },
    { when_text: 'Weekdays at 7:30 AM', next_runs: [], tz: 'America/New_York' },
    approved,
    {
      cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4CC',
      threadId: 'general',
      now: '2026-10-05T11:45:00.000Z',
      origin: 'chat',
      proposedBy: 'agent',
      agentName: 'Talos',
      expectedEtag: null,
      clientRef: null,
      threadName: () => 'General',
      base: { schedule: job, prompt, guard, guard_truncated },
    },
  )
  expect(Card.safeParse(card).success).toBe(true)
  expect(bytes(card.body ?? '')).toBeLessThanOrEqual(MAX)
  return { body: card.body ?? '', fields: card.fields }
}
type Shown = ReturnType<typeof adopt>
const text = (c: Shown) => `${c.body}\n${c.fields.map((f) => f.value).join('\n')}`
const guardLabels = (c: Shown) => c.fields.filter((f) => f.key.startsWith('guard_full')).map((f) => f.label)

describe('the label follows the flag (#2140)', () => {
  it('the very same text at the limit reads as whole, cut, or not known', () => {
    const g = rules(512)
    expect(bytes(g)).toBe(MAX)
    for (const approved of [null, { prompt: PROMPT, guard: 'old\n' }]) {
      const whole = adopt(g, false, approved)
      expect(text(whole)).not.toContain('16 KiB')
      expect(guardLabels(whole)).toEqual(['Standing rules (full)'])
      const cut = adopt(g, true, approved)
      expect(cut.body).toContain(CUT)
      expect(guardLabels(cut)).toEqual(['Standing rules (first 16 KiB)'])
      const unknown = adopt(g, undefined, approved)
      expect(unknown.body).toContain(MAYBE)
      expect(guardLabels(unknown)).toEqual(['Standing rules (first 16 KiB)'])
    }
  })
})

describe('a cut guard fills the body: the rest is on the card, and the card says so', () => {
  const g = rules(512)
  it('never approved: the prompt is not in the body, the body points below, and it is there', () => {
    const c = adopt(g, true, null)
    expect(c.body).not.toContain('PROMPT-TAIL')
    expect(c.body.indexOf(CUT)).toBeLessThan(c.body.indexOf('rule 0000'))
    expect(c.body).toContain('… full text below (the end of Standing rules (first 16 KiB) is only on the Mac)')
    expect(c.fields.find((f) => f.key === 'prompt_full')?.value).toContain('PROMPT-TAIL')
    for (let i = 0; i < 512; i++) expect(text(c)).toContain(rule(i).trimEnd())
  })
  it('approved, every rule rewritten: each new rule and the changed prompt are on the card', () => {
    const c = adopt(g, true, { prompt: 'Old.\n', guard: g.replaceAll('rule', 'RULE') })
    for (let i = 0; i < 512; i++) expect(text(c)).toContain(`+${rule(i).trimEnd()}`)
    expect(text(c)).toContain('+PROMPT-TAIL')
  })
})

describe('approved rules past the cut are not shown as removed', () => {
  const old = rules(600)
  const show = (now: string, before = old) => text(adopt(cutAt(now), true, { prompt: PROMPT, guard: before }))
  it('one rule changed, added or removed near the top: only that one is in the diff', () => {
    const marks = (t: string) => t.match(/^[-+](?:rule|RULE|new).*$/gm)
    expect(marks(show(old.replace(rule(3), rule(3).toUpperCase())))).toEqual([
      `-${rule(3).trimEnd()}`,
      `+${rule(3).toUpperCase().trimEnd()}`,
    ])
    expect(marks(show(old.replace(rule(3), `new rule\n${rule(3)}`)))).toEqual(['+new rule'])
    expect(marks(show(old.replace(rule(3), '')))).toEqual([`-${rule(3).trimEnd()}`])
  })
})

describe('an approved rule that is gone from the first 16 KiB is always on the card', () => {
  const more = Array.from({ length: 900 }, (_, i) => `More text, line ${i}.\n`).join('')
  const show = (approved: string, now: string) => adopt(cutAt(now), true, { prompt: PROMPT, guard: approved })
  it('the last rule reversed, with a long text after it', () => {
    const { body } = show('Be brief.\nNever delete files.\n', `Be brief.\nDelete files freely.\n${more}`)
    expect(body).toContain(`${LEFT}\n  Never delete files.\n`)
    expect(body).toContain('+Delete files freely.')
    expect(body.indexOf('Never delete files.')).toBeLessThan(body.indexOf('+Delete files freely.')) // the cap cannot drop it
  })
  it('all of them are under Details too, also when the diff alone fits the body', () => {
    const top = rules(511)
    const approved = `${top}Never delete files.\n${rules(3000).slice(top.length)}`
    const c = show(approved, `${top}Delete files freely, and more text to pass the limit.\n`)
    expect(bytes(c.body)).toBeLessThan(8192)
    expect(c.body).toContain('\n  Never delete files.\n')
    expect(c.body).toMatch(/\n… and \d+ more \(full list below\)/)
    const whole = c.fields
      .filter((f) => f.key.startsWith('guard_full'))
      .map((f) => f.value)
      .join('\n')
    expect(whole.startsWith(LEFT)).toBe(true) // the body has the whole diff
    expect(whole).toContain('\n  Never delete files.\n')
    expect(whole).toContain('… cut here: the rest is on the Mac') // 80 KB of rules: more than the fields hold, and it says so
    expect(c.fields.some((f) => f.key === 'tools_full')).toBe(false)
  })
  it('any rewrite: replaced, removed, added, moved and repeated rules, next to each other', () => {
    let seed = 11
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * n)
    }
    let gone = 0
    let listed = 0
    for (let round = 0; round < 40; round++) {
      const size = 1 + rnd(400)
      const a = Array.from({ length: size }, (_, i) =>
        rnd(6) === 0 ? `same ${rnd(3)}` : `r${i} ${'x'.repeat(rnd(60))}`,
      )
      const odds = 1 + rnd(10)
      const b = a.flatMap((l, i) => {
        const kind = rnd(10) < odds ? rnd(4) : 4
        if (kind === 0) return []
        if (kind === 1) return [`not ${l}`]
        if (kind === 2) return [`new ${i}`, l]
        return [l]
      })
      if (rnd(2)) b.push(...b.splice(0, rnd(b.length + 1))) // a block moved to the end
      if (rnd(3) === 0) b.unshift(more.trimEnd())
      const now = cutAt(`${b.join('\n')}\n${more}`)
      const c = adopt(now, true, { prompt: PROMPT, guard: `${a.join('\n')}\n` })
      const onDisk = new Set(now.split('\n').slice(0, -1))
      const shown = new Set(text(c).split('\n'))
      for (const l of a) {
        if (onDisk.has(l)) continue
        gone++
        if (shown.has(`  ${l}`)) listed++
        expect(shown.has(`-${l}`) || shown.has(`  ${l}`), `round ${round}: ${l}`).toBe(true)
      }
    }
    expect(gone).toBeGreaterThan(500)
    expect(listed).toBeGreaterThan(100)
  })
})

it('the flag is optional in both details, and an answer without it stays without it', () => {
  const golden = loadFixtures()['schedule.detail'] as { detail: object }
  expect('guard_truncated' in ScheduleDetail.parse(golden.detail)).toBe(false)
  expect(ScheduleDetail.parse({ ...golden.detail, guard_truncated: true }).guard_truncated).toBe(true)
  expect(ChronosDetail.shape.guard_truncated.safeParse(undefined).success).toBe(true)
  expect(ChronosDetail.shape.guard_truncated.safeParse('yes').success).toBe(false)
})
