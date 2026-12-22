// What the owner picked or typed on a card and has not sent outlives the unmount a thread hop causes, and only for that card as it reads now.

import {
  bindingFrom,
  type CardT,
  composeDialogCard,
  composePermissionCard,
  payloadHash,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { loadAnswerDraft, updateAnswerDraft } from '../../src/features/cards/answerDrafts.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

const NOW = Date.now()
const ID = 'c_01JBF3V7Q8K2M4N6P8R0S2T40A'
const OTHER_ID = 'c_01JBF3V7Q8K2M4N6P8R0S2T40B'

const dialogCard = (over: Partial<WorkerDialogT>, id = ID): CardT =>
  composeDialogCard({
    card_id: id,
    dialog: {
      id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
      kind: 'agent_question',
      subject: null,
      options: [],
      cursor: null,
      seen_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + 900_000).toISOString(),
      ...over,
    },
    thread_id: 'general',
    thread_name: 'General',
    now: NOW,
  }) as CardT

const several = (id = ID, first = 'Which color?') =>
  dialogCard(
    {
      questions: [
        { header: 'Color', question: first, options: ['Red', 'Blue'] },
        { header: 'Size', question: 'Which size?', options: ['Small', 'Other…'], free_text: 1 },
      ],
    },
    id,
  )
const single = (id = ID, subject = 'Which size?') =>
  dialogCard({ subject, options: ['Small', 'Other…'], free_text: 1 }, id)
const permission = (id = ID, command = 'aws s3 cp build s3://prod-bucket/') =>
  composePermissionCard({
    request: {
      request_id: 'abcde',
      tool_name: 'Bash',
      description: 'Upload the build',
      input_preview: JSON.stringify({ command }),
    },
    card_id: id,
    thread_id: 'general',
    now: NOW,
    client_version: '2.1.312',
    deny_note: true,
  })
const revisable = (id = ID, body = 'Hi, thanks for holding the room.') => makeCard({ id, body })

const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const type = (words: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value: words } })
const group = (header: string) => screen.getByRole('group', { name: new RegExp(`^${header}`) })
const pick = (header: string, label: string) =>
  fireEvent.click(armed(within(group(header)).getByRole('radio', { name: label })))

const WORDS = 'the one from last week'
type Kind = {
  name: string
  card: (id?: string, asks?: string) => CardT
  fill: () => void
  send: string
}
const kinds: Kind[] = [
  {
    name: 'several questions',
    card: several,
    fill: () => {
      pick('Color', 'Blue')
      pick('Size', 'Other…')
      type(WORDS)
    },
    send: 'Send your answers',
  },
  { name: 'one question with a text box', card: single, fill: () => type(WORDS), send: 'Send your answer' },
  {
    name: 'a deny note',
    card: permission,
    fill: () => {
      fireEvent.click(armed(button('Deny with a note')))
      type(WORDS)
    },
    send: 'Send deny',
  },
  {
    name: 'a revision note',
    card: revisable,
    fill: () => {
      fireEvent.click(armed(button(/^More/)))
      fireEvent.click(armed(screen.getByText(/what to change$/)))
      type(WORDS)
    },
    send: 'Send note',
  },
]

/** The words in a text box on screen, or '' when the card shows none. */
const shown = () =>
  screen
    .queryAllByRole('textbox')
    .map((b) => (b as HTMLInputElement).value)
    .join('')
const checked = () => screen.queryAllByRole('radio').filter((r) => (r as HTMLInputElement).checked).length

let restoreIO = () => {}
beforeEach(() => {
  restoreIO = installAlwaysVisible()
})
afterEach(() => restoreIO())

describe.each(kinds)('unsent answer: $name', ({ card, fill, send }) => {
  const show = (c: CardT) => {
    const client = setup({ cards: [c] })
    renderWith(<LiveCard id={c.id} />, client)
    return client
  }

  it('is back when the card is mounted again', () => {
    const c = card()
    show(c)
    fill()
    cleanup()
    show(c)
    expect(shown()).toBe(WORDS)
    expect(button(send).disabled).toBe(false)
  })

  it('never shows on another card', () => {
    show(card())
    fill()
    cleanup()
    show(card(OTHER_ID))
    expect(shown()).toBe('')
    expect(checked()).toBe(0)
  })

  it('never shows on the same card once what it asks changed, mounted again or on screen', () => {
    const changed = card(ID, 'Something else entirely')
    const client = show(card())
    fill()
    act(() => client.store.setState((s) => ({ ...s, cards: [changed] })))
    expect(shown()).toBe('')
    expect(checked()).toBe(0)
    cleanup()
    show(changed)
    expect(shown()).toBe('')
    expect(checked()).toBe(0)
  })

  it('is forgotten once sent, also when the card left the screen before the answer was taken', async () => {
    const c = card()
    const client = show(c)
    let taken = () => {}
    const resolve = vi.spyOn(client, 'resolveCard').mockImplementation(
      () =>
        new Promise((r) => {
          taken = () => r(undefined as never)
        }),
    )
    fill()
    fireEvent.click(armed(button(send)))
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
    expect(JSON.stringify(resolve.mock.calls[0])).toContain(WORDS)
    cleanup()
    await act(async () => taken())
    show(c)
    expect(shown()).toBe('')
    expect(checked()).toBe(0)
  })

  it('stays when the send failed', async () => {
    const c = card()
    const client = show(c)
    vi.spyOn(client, 'resolveCard').mockRejectedValue(new TypeError('offline'))
    fill()
    fireEvent.click(armed(button(send)))
    await screen.findByRole('alert')
    cleanup()
    show(c)
    expect(shown()).toBe(WORDS)
  })

  it('is forgotten when the card was settled elsewhere', () => {
    const c = card()
    show(c)
    fill()
    cleanup()
    show({ ...c, state: 'superseded' })
    cleanup()
    show(c)
    expect(shown()).toBe('')
    expect(checked()).toBe(0)
  })

  it.each([false, true])('is forgotten at session end (keepUnsent: %s)', async (keepUnsent) => {
    const c = card()
    show(c)
    fill()
    cleanup()
    await clearLocalData(createMemoryStorage(), { keepUnsent })
    show(c)
    expect(shown()).toBe('')
    expect(checked()).toBe(0)
  })
})

it('a card altered on the way shows no kept answer', () => {
  const c = several()
  renderWith(<LiveCard id={c.id} />, setup({ cards: [c] }))
  pick('Color', 'Blue')
  cleanup()
  const altered = { ...several(ID, 'Delete everything?'), payload_hash: c.payload_hash }
  expect(payloadHash(bindingFrom(altered))).not.toBe(altered.payload_hash)
  renderWith(<LiveCard id={c.id} />, setup({ cards: [altered] }))
  expect(screen.queryAllByRole('radio')).toHaveLength(0)
  expect(screen.getByRole('alert').textContent).toContain('altered')
})

it('the store is bounded: the oldest draft goes first, one still being written stays', () => {
  updateAnswerDraft('first', 'h', () => ({ text: 'a' }))
  updateAnswerDraft('second', 'h', () => ({ text: 'b' }))
  for (let i = 0; i < 48; i++) updateAnswerDraft(`n${i}`, 'h', () => ({ text: 'x' }))
  updateAnswerDraft('first', 'h', () => ({ text: 'aa' }))
  updateAnswerDraft('last', 'h', () => ({ text: 'z' }))
  expect(loadAnswerDraft('first', 'h').text).toBe('aa')
  expect(loadAnswerDraft('second', 'h').text).toBe('')
  expect(loadAnswerDraft('last', 'h').text).toBe('z')
})
