// A card of several questions at once (the agent's AskUserQuestion tabs): what the workers file and the card may carry, how a reader from before it
// takes one, and which signed answers fit.
import { describe, expect, it } from 'vitest'
import { composeDialogCard, dialogAnswersFit, dialogOf, WorkerDialog } from '../src/index.ts'
import { FIXED_NOW, TABS } from './support/needs-you-fixtures.ts'

const qs = TABS.questions ?? []

describe('the dialog of several questions', () => {
  it('becomes a card that binds every question', () => {
    const card = composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: TABS,
      thread_id: 'trip',
      thread_name: 'Trip',
      now: FIXED_NOW,
    })
    expect(card && dialogOf(card)).toMatchObject({ dialog_kind: 'agent_question', options: [], questions: qs })
    expect(card?.title).toBe('A question from Trip')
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
})
