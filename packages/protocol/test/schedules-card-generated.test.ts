// run: cp this file to <worktree>/packages/protocol/test/ and, in packages/protocol, `npx vitest run test/schedules-card-generated.test.ts` (fixed seed; the same cases are in schedules-card-tools.test.ts)
import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  Card,
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  MAX_FRAME_BYTES,
  payloadHash,
  type ScheduleApproved,
  type ScheduleChangeT,
  type ScheduleT,
  toolsCanAct,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const snap = (loadFixtures()['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const daily = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const preview = { when_text: 'Weekdays at 7:30 AM', next_runs: ['2026-10-06T07:30:00-04:00'], tz: 'America/New_York' }
const disk = (tools: string[], permissions: ScheduleT['permissions'] = 'restricted'): ScheduleT =>
  ({ ...daily, permissions, allowed_tools: tools }) as ScheduleT
const mkOpts = (schedule: ScheduleT | null, prompt: string, guard: string | null): ComposeScheduleCardOpts => ({
  cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4CC',
  threadId: 'general',
  now: '2026-10-05T11:45:00.000Z',
  origin: 'chat',
  proposedBy: 'agent',
  agentName: 'Talos',
  expectedEtag: `sha256:${'2'.repeat(64)}`,
  clientRef: null,
  threadName: () => 'General',
  base: schedule ? { schedule, prompt, guard } : null,
})

// a small seeded generator (mulberry32): the same cases on every run
function rng(seed: number) {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const UNITS = ['a', 'z', '汉', '😀', '"', '\n', '\u0001', '\\', 'é', ' ']
const CAN_ACT = ['Bash', 'Edit', 'Write', 'mcp__svc__send', 'WebFetch']
const bytes = (s: string) => new TextEncoder().encode(s).length
const seen = { cards: 0, cut: 0, maxBytes: 0 }

describe('generated schedule cards (#1763): seed 1763, every card path', () => {
  const r = rng(1763)
  const int = (n: number) => Math.floor(r() * n)
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)] as T
  const text = (n: number) => Array.from({ length: n }, () => pick(UNITS)).join('')
  const tool = (i: number) => {
    const body = `/${i}/${text(1 + int(r() < 0.3 ? 120 : 20))}`.slice(0, 180)
    return r() < 0.35 ? `${pick(CAN_ACT)}(${body})` : `${pick(['Read', 'Grep', 'Glob'])}(${body})`
  }
  const lines = (tag: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${tag} ${i} ${text(int(80))}`).join('\n')
  const paths = [
    'create',
    'adopt-new',
    'adopt-unknown',
    'adopt-tools',
    'adopt-fields',
    'update-from-full',
    'update',
  ] as const

  for (let k = 0; k < 120; k++) {
    const path = paths[k % paths.length] as (typeof paths)[number]
    const nTools = r() < 0.5 ? int(15) : int(60)
    const tools = Array.from({ length: nTools }, (_, i) => tool(i))
    const old = tools.filter(() => r() < 0.5)
    const big = r() < 0.2
    const nLines = big ? 1500 + int(1500) : int(120)
    const oldPrompt = lines('old', nLines)
    const newPrompt = r() < 0.5 ? lines('new', nLines) : `${oldPrompt}\nextra ${text(30)}`
    const oldGuard = r() < 0.5 ? null : lines('g', int(big ? 800 : 40))
    const newGuard = r() < 0.5 ? oldGuard : lines('h', int(big ? 800 : 40))
    it(`${k} ${path}${big ? ' (big)' : ''}: can-act tools reach the body or Details, any cut is announced, the frame fits`, () => {
      let card: ReturnType<typeof composeScheduleCard>
      let mustSee: string[]
      const schedule = disk(tools)
      const adoptChange: ScheduleChangeT = { op: 'adopt', id: daily.id, content_hash: daily.content_hash }
      const acting = (xs: string[]) => xs.filter((t) => toolsCanAct([t]))
      if (path === 'create') {
        const draft = {
          id: 'new-job',
          name: 'New Job',
          description: '',
          when: { type: 'daily', time: '09:00' },
          catchup_min: 60,
          enabled: true,
          runner: 'headless',
          permissions: 'restricted',
          allowed_tools: tools.slice(0, 40),
          model: null,
          notify: 'failure',
          thread_id: null,
          prompt: newPrompt.slice(0, 8000),
        }
        card = composeScheduleCard({ op: 'create', draft } as ScheduleChangeT, preview, null, mkOpts(null, '', null))
        mustSee = acting(tools.slice(0, 40))
      } else if (path.startsWith('adopt')) {
        const approved: ScheduleApproved | null =
          path === 'adopt-new'
            ? null
            : path === 'adopt-unknown'
              ? { prompt: oldPrompt, guard: oldGuard }
              : path === 'adopt-tools'
                ? { prompt: oldPrompt, guard: oldGuard, tools: { permissions: 'restricted', allowed_tools: old } }
                : ({
                    prompt: oldPrompt,
                    guard: oldGuard,
                    fields: { permissions: 'restricted', allowed_tools: old },
                  } as ScheduleApproved)
        card = composeScheduleCard(adoptChange, preview, approved, mkOpts(schedule, newPrompt, newGuard))
        mustSee = acting(tools).filter((t) => !(approved?.tools || approved?.fields) || !old.includes(t))
      } else {
        const fromFull = path === 'update-from-full'
        const base = fromFull ? disk([], 'full') : disk(old)
        const set = {
          permissions: 'restricted',
          allowed_tools: tools,
          ...(r() < 0.5 ? { prompt: newPrompt.slice(0, 8000) } : {}),
        }
        card = composeScheduleCard(
          { op: 'update', id: daily.id, base_etag: daily.etag, set } as ScheduleChangeT,
          preview,
          null,
          mkOpts(base, oldPrompt, oldGuard),
        )
        mustSee = acting(tools).filter((t) => fromFull || !old.includes(t))
      }
      const bodyText = card.body ?? ''
      const detail = card.fields.map((f) => f.value).join('\n')
      const frame = JSON.stringify({
        v: 1,
        id: 'f_01JBF3V7Q8K2M4N6P8R0S2T4CC',
        ts: 1_760_000_000_000,
        type: 'card.create',
        card,
      })
      seen.cards++
      seen.maxBytes = Math.max(seen.maxBytes, bytes(frame))
      if (card.fields.some((f) => f.label.includes(', cut'))) seen.cut++
      expect(bytes(frame)).toBeLessThanOrEqual(MAX_FRAME_BYTES)
      expect(Card.safeParse(card).success).toBe(true)
      expect(card.payload_hash).toBe(payloadHash(bindingFrom(card)))
      const detailBytes = card.fields
        .filter((f) => f.key !== 'new_prompt')
        .reduce((n, f) => n + bytes(JSON.stringify(f)), 0)
      expect(detailBytes).toBeLessThanOrEqual(180_000)
      const cutField = card.fields.some((f) => f.label.includes(', cut'))
      if (cutField) expect(bodyText).toContain('is only on the Mac')
      const announced = cutField || /full (list|text) below/.test(bodyText)
      for (const t of mustSee) {
        const seen = bodyText.includes(t) || detail.includes(t)
        if (!seen) expect(announced, `cut with no notice: ${JSON.stringify(t.slice(0, 40))}`).toBe(true)
      }
      // a tool missing from the body is announced, never silently dropped
      if (mustSee.some((t) => !bodyText.includes(t)))
        expect(/full (list|text) below|only on the Mac/.test(bodyText)).toBe(true)
    })
  }

  it('ran every card path, and some cards hit the budget', () => {
    expect(seen.cards).toBe(120)
    expect(seen.cut).toBeGreaterThan(0)
  })
})
