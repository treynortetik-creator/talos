// The generic menu card (`generic_select`): a numbered menu the Mac read off a pane and no reader names. What the workers file and the card may carry,
// the words every surface uses, and how a reader from before the kind takes one.
import { describe, expect, it } from 'vitest'
import {
  bindingFrom,
  composeDialogCard,
  DIALOG_WORDING,
  DialogCardPayload,
  dialogOf,
  parseWorkersFile,
  payloadHash,
  type WorkerDialogT,
} from '../src/index.ts'
import { dialogOn, FIXED_NOW } from './support/needs-you-fixtures.ts'

const menu: WorkerDialogT = {
  ...dialogOn('Gm4Zq3LmWt5RcXvNa2KdBe', 'generic_select', 'Choose an output format ⏎ How should it be written?', [
    'JSON',
    'CSV',
    'Cancel',
  ]),
  cursor: null,
}
const compose = (d: WorkerDialogT) =>
  composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T405',
    dialog: d,
    thread_id: 'work',
    thread_name: 'Work',
    now: FIXED_NOW,
  })

describe('the generic menu card', () => {
  it('makes a card that binds the screen text and every row, with the table words', () => {
    const card = compose(menu)
    expect(card).not.toBeNull()
    if (!card) return
    expect(card.title).toBe(DIALOG_WORDING.title.generic_select.replaceAll('{thread}', 'Work'))
    expect(card.body).toBe(DIALOG_WORDING.sentence.generic_select.replaceAll('{thread}', 'Work'))
    expect(dialogOf(card)).toMatchObject({
      dialog_kind: 'generic_select',
      subject: menu.subject,
      options: menu.options,
    })
    expect(card.payload_hash).toBe(payloadHash(bindingFrom(card)))
    expect(DialogCardPayload.safeParse({ ...(card.payload as object), subject: null }).success).toBe(false)
  })

  it('is high risk with the unknown-menu line unless the maker says how the menu was judged', () => {
    const judged = (judgement?: { menu: 'harmless' | 'money'; warning: string | null }) =>
      composeDialogCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T405',
        dialog: menu,
        thread_id: 'work',
        thread_name: 'Work',
        now: FIXED_NOW,
        ...(judgement ? { menu: judgement } : {}),
      })
    expect(judged()).toMatchObject({ risk: 'high', warning: DIALOG_WORDING.menuWarning.unknown })
    const money = judged({ menu: 'money', warning: DIALOG_WORDING.menuWarning.money })
    expect(money).toMatchObject({ risk: 'high', warning: DIALOG_WORDING.menuWarning.money })
    // the line is part of what the owner signs
    expect(money?.payload_hash).toBe(payloadHash(bindingFrom(money as NonNullable<typeof money>)))
    expect(money?.payload_hash).not.toBe(judged()?.payload_hash)
    const plain = judged({ menu: 'harmless', warning: null })
    expect(plain?.risk).toBe('low')
    expect(plain).not.toHaveProperty('warning')
  })

  it('a reader that does not know a kind drops that one dialog and keeps the thread', () => {
    const file = JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date(FIXED_NOW).toISOString(), workers_supported: true },
      threads: {
        work: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-work',
          pane_pid: 0,
          cwd: '/tmp',
          error: null,
          dialog: { ...menu, kind: 'a_later_kind' },
        },
      },
    })
    const read = parseWorkersFile(file)
    expect(read?.threads.work?.state).toBe('live')
    expect(read?.threads.work?.dialog).toBeUndefined()
  })
})
