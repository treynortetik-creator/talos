// A card of several questions at once (the agent's AskUserQuestion tabs): what the workers file and the card may carry, how a reader from before it
// takes one, and which signed answers fit.
import { describe, expect, it } from 'vitest'
import {
  CardResolveFrame,
  composeDialogCard,
  DialogAnswer,
  DialogResult,
  dialogAnswersFit,
  dialogOf,
  WorkerDialog,
} from '../src/index.ts'
import { FIXED_NOW, QUESTION, TABS } from './support/needs-you-fixtures.ts'

const qs = TABS.questions ?? []

describe('the dialog of several questions', () => {
  it('is a question with nothing of its own and 2 to 4 tabs', () => {
    expect(WorkerDialog.safeParse(TABS).success).toBe(true)
    const one = qs[0] as (typeof qs)[number]
    for (const bad of [
      { ...TABS, options: ['Red'] },
      { ...TABS, subject: 'Which color?' },
      { ...TABS, free_text: 0 },
      { ...TABS, kind: 'tool_permission' },
      { ...TABS, questions: [one] },
      { ...TABS, questions: [one, one, one, one, one] },
      { ...TABS, questions: [one, { ...one, options: ['x'] }] },
      { ...TABS, questions: [one, { ...one, free_text: 2 }] },
      { ...TABS, questions: [one, { ...one, extra: 1 }] },
    ])
      expect(WorkerDialog.safeParse(bad).success, JSON.stringify(bad)).toBe(false)
  })
  it('without its questions it is no dialog: a reader from before them cannot card the first tab alone', () => {
    const { questions: _dropped, ...older } = TABS
    expect(WorkerDialog.safeParse(older).success).toBe(false)
  })
  it('becomes a card that binds every question', () => {
    const card = composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: TABS,
      thread_id: 'trip',
      thread_name: 'Trip',
      now: FIXED_NOW,
    })
    expect(card && dialogOf(card)).toMatchObject({ dialog_kind: 'agent_question', options: [], questions: qs })
    expect(card?.title).toBe("A question from Trip's session")
  })
})

describe('the answers', () => {
  const good = [{ choice: 1 }, { choice: 2, text: 'extra large' }]
  it('are one per question, in range, with words exactly for the free-text option', () => {
    expect(dialogAnswersFit(qs, good)).toBe(true)
    for (const bad of [
      undefined,
      [],
      good.slice(0, 1),
      [...good, { choice: 0 }],
      [{ choice: 2 }, good[1]],
      [{ choice: -1 }, good[1]],
      [{ choice: 0.5 }, good[1]],
      [{ choice: 0, text: 'x' }, good[1]],
      [good[0], { choice: 2 }],
      [good[0], { choice: 2, text: ' padded' }],
      [good[0], { choice: 2, text: 'two\nlines' }],
      [good[0], { choice: 2, text: 'p'.repeat(121) }],
      [good[0], { choice: 0, more: true }],
    ])
      expect(dialogAnswersFit(qs, bad), JSON.stringify(bad)).toBe(false)
  })
  it('take no words the pane could not show back: a row\u2019s own name, or more than its row holds', () => {
    const narrow = [qs[0] as (typeof qs)[number], { ...(qs[1] as (typeof qs)[number]), text_max: 20 }]
    const typed = (text: string, on = qs) => dialogAnswersFit(on, [good[0], { choice: 2, text }])
    const taken = (qs[1]?.options ?? []).slice(0, 2)
    expect(taken.length).toBe(2)
    for (const bad of [...taken, [...(taken[0] ?? '')].join(' '), 'Type something.', 'Chat about this'])
      expect(typed(bad), bad).toBe(false)
    for (const bad of ['[ ] extra', 'extra \u2714', 'a \u2502 b']) expect(typed(bad), bad).toBe(false)
    expect(typed('w'.repeat(20), narrow)).toBe(true)
    expect(typed('w'.repeat(21), narrow)).toBe(false)
    expect(typed('\u5bbd'.repeat(11), narrow)).toBe(false)
    expect(WorkerDialog.safeParse({ ...TABS, questions: narrow }).success).toBe(true)
  })
  it('travel in the card.resolve frame, 2 to 4 of them and nothing extra in one', () => {
    const shape = CardResolveFrame.shape.answers
    expect(shape.safeParse(good).success).toBe(true)
    expect(shape.safeParse(undefined).success).toBe(true)
    for (const bad of [[good[0]], [1, 2, 3, 4, 5].map(() => ({ choice: 0 })), [good[0], { choice: 0, x: 1 }]])
      expect(shape.safeParse(bad).success).toBe(false)
  })
  it('an answer file says `answers`, and a stopped one is partial with `tabs`', () => {
    expect(DialogAnswer.shape.action.safeParse('answers').success).toBe(true)
    const result = {
      v: 1,
      dialog_id: TABS.id,
      control_id: 'dc_1',
      source: 'card',
      outcome: 'partial',
      reason: 'tabs',
      at: new Date(FIXED_NOW).toISOString(),
    }
    expect(DialogResult.safeParse(result).success).toBe(true)
  })
  it('leaves a one-question dialog as it was', () => {
    expect(WorkerDialog.safeParse(QUESTION).success).toBe(true)
  })
})
