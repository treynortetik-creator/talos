// The card of several questions at once (the agent's AskUserQuestion tabs): every question with its options and its Other box, and ONE signed answer
// that carries a choice for each.

import { type CardT, composeDialogCard, DIALOG_TABS_STOPPED_TEXT, type WorkerDialogT } from '@talos-app/protocol'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DIALOG_TEXT_REFUSED } from '../../src/features/cards/DialogQuestions.tsx'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const tabsDialog: WorkerDialogT = {
  id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
  kind: 'agent_question',
  subject: null,
  options: [],
  cursor: null,
  questions: [
    { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
    { header: 'Size', question: 'Which size do you want?', options: ['Small', 'Large', 'Other…'], free_text: 2 },
    { header: 'Shape', question: 'Which shape should it be? ‮', options: ['Round', 'Round '] },
  ],
  seen_at: iso(NOW),
  expires_at: iso(NOW + 900_000),
}

const card = (over: Partial<CardT> = {}): CardT => ({
  ...(composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
    dialog: tabsDialog,
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT),
  ...over,
})

const show = (c: CardT) => {
  const client = setup({ cards: [c] })
  renderWith(<LiveCard id={c.id} />, client)
  return client
}
const group = (header: string) => screen.getByRole('group', { name: new RegExp(`^${header}`) })
// two options may read the same: the first of them
const pick = (header: string, label: string) =>
  fireEvent.click(armed(within(group(header)).getAllByRole('radio', { name: label })[0] as HTMLElement))
const send = () => screen.getByRole('button', { name: 'Send your answers' }) as HTMLButtonElement

describe('a card of several questions', () => {
  it('shows each question under its tab name with its options, hidden characters marked, and no text box until Other is picked', () => {
    show(card())
    expect(screen.getByRole('heading', { name: "A question from General's session" })).toBeTruthy()
    expect(screen.queryByTestId('dialog-subject')).toBeNull()
    expect(
      within(group('Color'))
        .getAllByRole('radio')
        .map((r) => r.closest('label')?.textContent),
    ).toEqual(['Red', 'Blue'])
    expect(within(group('Color')).getByText('Which color do you prefer?')).toBeTruthy()
    expect(within(group('Shape')).getByText('Which shape should it be? ⟦U+202E⟧')).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(send().disabled).toBe(true)
  })

  it('sends only once every question has an answer, as one resolve carrying all of them', async () => {
    const client = show(card())
    const resolve = vi.spyOn(client, 'resolveCard')
    pick('Color', 'Blue')
    pick('Size', 'Large')
    expect(send().disabled).toBe(true)
    pick('Shape', 'Round')
    expect(send().disabled).toBe(false)
    await act(async () => void fireEvent.click(armed(send())))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    const [, input] = resolve.mock.calls[0] as [string, Record<string, unknown>]
    expect(input).toMatchObject({ action: 'primary', answers: [{ choice: 1 }, { choice: 1 }, { choice: 0 }] })
    expect(input).not.toHaveProperty('choice')
    expect(input).not.toHaveProperty('text')
  })

  it('Other asks for words: the button waits for one clean line, which goes with that question only', async () => {
    const client = show(card())
    const resolve = vi.spyOn(client, 'resolveCard')
    pick('Color', 'Red')
    pick('Shape', 'Round')
    pick('Size', 'Other…')
    const box = within(group('Size')).getByRole('textbox')
    expect(send().disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'extra‮large' } })
    expect(send().disabled).toBe(true)
    expect(within(group('Size')).getByText('Use plain text on one line.')).toBeTruthy()
    fireEvent.change(box, { target: { value: '  extra large ' } })
    await act(async () => void fireEvent.click(armed(send())))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect((resolve.mock.calls[0] as [string, { answers: unknown }])[1].answers).toEqual([
      { choice: 0 },
      { choice: 2, text: 'extra large' },
      { choice: 0 },
    ])
  })

  it('Other refuses words that read as one of the choices, or are too long for the Mac, and says which', () => {
    const narrow = tabsDialog.questions?.map((q) => (q.free_text === undefined ? q : { ...q, text_max: 20 }))
    show(
      composeDialogCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
        dialog: { ...tabsDialog, questions: narrow },
        thread_id: 'general',
        thread_name: 'General',
        now: NOW,
      }) as CardT,
    )
    pick('Color', 'Red')
    pick('Shape', 'Round')
    pick('Size', 'Other…')
    const box = within(group('Size')).getByRole('textbox')
    fireEvent.change(box, { target: { value: 'Sm all' } })
    expect(send().disabled).toBe(true)
    expect(within(group('Size')).getByText(DIALOG_TEXT_REFUSED.row)).toBeTruthy()
    fireEvent.change(box, { target: { value: 'a much longer answer than fits' } })
    expect(send().disabled).toBe(true)
    expect(within(group('Size')).getByText(DIALOG_TEXT_REFUSED.wide)).toBeTruthy()
    fireEvent.change(box, { target: { value: 'extra large' } })
    expect(send().disabled).toBe(false)
  })

  it('words typed under Other are dropped when another option is picked', async () => {
    const client = show(card())
    const resolve = vi.spyOn(client, 'resolveCard')
    pick('Color', 'Red')
    pick('Shape', 'Round')
    pick('Size', 'Other…')
    fireEvent.change(within(group('Size')).getByRole('textbox'), { target: { value: 'tiny' } })
    pick('Size', 'Small')
    await act(async () => void fireEvent.click(armed(send())))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect((resolve.mock.calls[0] as unknown as [string, { answers: unknown[] }])[1].answers[1]).toEqual({ choice: 0 })
  })

  it('a stopped answer says nothing was submitted, with no choices left to press', () => {
    show(card({ state: 'failed', result: { ok: false, text: DIALOG_TABS_STOPPED_TEXT, at: iso(NOW), ran: 'unknown' } }))
    expect(screen.getByTestId('dialog-result').textContent).toBe(DIALOG_TABS_STOPPED_TEXT)
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Send your answers' })).toBeNull()
  })
})
