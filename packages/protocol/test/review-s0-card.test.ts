// Regression tests for composeScheduleCard() and the hash binding. Each case pins a bug that was found and fixed.
import { describe, expect, it } from 'vitest'
import {
  type ComposeScheduleCardOpts,
  composeScheduleCard,
  type ScheduleChangeT,
  type ScheduleT,
} from '../src/index.ts'
import { loadFixtures } from './helpers.ts'

const fixtures = loadFixtures()
const snap = (fixtures['schedules.snapshot'] as { snapshot: { schedules: ScheduleT[] } }).snapshot
const base = snap.schedules.find((s) => s.id === 'daily-digest') as ScheduleT
const PROMPT = "Summarise yesterday's activity and post it.\n"
const preview = { when_text: 'Every day at 9:00 AM', next_runs: ['2026-10-06T09:00:00-04:00'], tz: 'America/New_York' }
const opts = (o: Partial<ComposeScheduleCardOpts> = {}): ComposeScheduleCardOpts => ({
  cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4CC',
  threadId: 'general',
  now: '2026-10-05T11:45:00.000Z',
  origin: 'chat',
  proposedBy: 'agent',
  agentName: 'Talos',
  expectedEtag: `sha256:${'2'.repeat(64)}`,
  clientRef: null,
  threadName: (id) => (id === null ? 'General (default)' : id),
  base: { schedule: base, prompt: PROMPT, guard: null },
  ...o,
})

describe('review S0: the card is bound to the version it displays', () => {
  it('refuses an update whose base (the diff and risk source) is not the version base_etag names', () => {
    // The bridge reads the prompt (detail) and the etag (snapshot) in separate Chronos calls. If they come from
    // different moments, the card shows a diff and a risk computed against text that is not what apply will replace.
    const stale: ScheduleT = { ...base, etag: `sha256:${'9'.repeat(64)}` }
    const change: ScheduleChangeT = { op: 'update', id: base.id, base_etag: base.etag, set: { prompt: PROMPT } }
    // Shown: "Prompt: unchanged", risk low. Bound: base_etag of a version whose prompt may be anything.
    expect(() =>
      composeScheduleCard(change, preview, null, opts({ base: { schedule: stale, prompt: PROMPT, guard: null } })),
    ).toThrow()
  })

  it('refuses an adopt whose bound content_hash is not the on-disk version it shows', () => {
    const change: ScheduleChangeT = { op: 'adopt', id: base.id, content_hash: `sha256:${'7'.repeat(64)}` }
    expect(base.content_hash).not.toBe(change.content_hash)
    expect(() =>
      composeScheduleCard(
        change,
        preview,
        { prompt: 'old\n', guard: null },
        opts({ base: { schedule: base, prompt: 'new\n', guard: null } }),
      ),
    ).toThrow()
  })
})

describe('review S0: no field the card hides', () => {
  it('an adopt of a command job whose command changed on disk does not read as "unchanged"', () => {
    // content_hash covers `command`, `restricted`, `allowed_tools`, `model`, `in_session`, `headless` as well as the
    // text. The approved record only keeps prompt + guard, so an outside edit to any of those produces this card.
    const cmd: ScheduleT = {
      ...base,
      id: 'nightly-cmd',
      kind: 'command',
      permissions: 'command',
      runner: 'headless',
      prompt_preview: '',
      prompt_bytes: 0,
      changed_outside: true,
      today: 'held',
      editable: false,
      read_only_reason: 'Command jobs are edited at the Mac',
    }
    const change: ScheduleChangeT = { op: 'adopt', id: cmd.id, content_hash: cmd.content_hash }
    const card = composeScheduleCard(
      change,
      preview,
      { prompt: '', guard: null },
      opts({ base: { schedule: cmd, prompt: '', guard: null } }),
    )
    expect(card.risk).toBe('high')
    expect(card.body).not.toMatch(/Prompt: unchanged\s*$/)
  })
})
