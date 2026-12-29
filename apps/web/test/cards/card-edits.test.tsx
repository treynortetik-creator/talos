import {
  bindingFrom,
  type CardT,
  composeDialogCard,
  composePermissionCard,
  payloadHash,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { loadEditDraft, resetEditDraftsForTests } from '../../src/features/cards/editDrafts.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

// What the owner picked or typed on a card and has not sent outlives the unmount a thread hop causes, and only for that card as it reads now.
describe('card answer drafts', () => {
  const NOW = Date.now()
  const ID = 'c_01JBF3V7Q8K2M4N6P8R0S2T40A'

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
        fireEvent.click(button('Details'))
        fireEvent.click(armed(button('Deny and tell your agent why')))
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

  it('double tapping Allow in Details cannot hit Stop underneath', async ({ onTestFinished }) => {
    onTestFinished(() => void vi.restoreAllMocks())
    let t = 1000
    vi.spyOn(armClock, 'now').mockImplementation(() => t)
    const lag = vi.spyOn(armClock, 'lag').mockReturnValue(0)
    const card = { ...permission(ID, 'git push'), seen: { finds: [] } }
    const stop = vi.fn()
    renderWith(
      <>
        <LiveCard id={ID} />
        <button type="button" onClick={stop}>
          Stop
        </button>
      </>,
      setup({ cards: [card] }),
    )
    const tap = (el: Element) => {
      fireEvent.pointerDown(el)
      fireEvent.click(el, { detail: 1 })
    }
    tap(await screen.findByTestId('permission-open'))
    await screen.findByTestId('permission-details')
    t += ARM_MS
    tap(screen.getByText('Allow'))
    await waitFor(() => expect(screen.queryByTestId('permission-details')).toBeNull())
    const under = button('Stop')
    t += ARM_MS - 1
    tap(under)
    t += 300
    lag.mockReturnValueOnce(300)
    tap(under)
    expect(stop).not.toHaveBeenCalled()
    t -= 300
    fireEvent.click(under, { detail: 0 })
    expect(stop).toHaveBeenCalledTimes(1)
    t++
    tap(under)
    expect(stop).toHaveBeenCalledTimes(2)
  })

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
})

// #2232: the page that sent a decision hides the card's buttons ("Sending…") until the card leaves `pending`. The relay sends no
// update when it takes the tap, so when it later puts the card back (the Mac never took the decision, or refused it) this page
// sees pending to pending: it kept "Sending…" for good and the card could not be decided again here.
describe('card put back same page', () => {
  describe('a card put back to pending on the page that decided it', () => {
    it('comes back with the edit, so the next tap does not send the unedited text', async () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      const resolve = vi.spyOn(client, 'resolveCard').mockResolvedValue()
      renderWith(<LiveCard id={card.id} />, client)
      fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: 'My own words' } })
      fireEvent.click(armed(screen.getByRole('button', { name: 'Send edited' })))
      await screen.findByTestId('collapse-line')
      act(() => client.emit('card.update', { card_id: card.id, state: 'pending', reason: 'resolve_rejected' }))
      fireEvent.click(armed(await screen.findByRole('button', { name: 'Send edited' })))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
      expect(resolve.mock.calls[1]?.[1].edited).toMatchObject({ body: 'My own words' })
    })
  })
})

describe('unsent body edits', () => {
  afterEach(resetEditDraftsForTests)

  it('restores the body across navigation and forgets it when the session ends', async () => {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const mount = () => renderWith(<LiveCard id={card.id} />, client)
    const first = mount()
    await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const draft = 'Updated release notes 🌙 שלום'
    const editor = () => screen.getByRole('textbox', { name: 'Message body' }) as HTMLTextAreaElement
    fireEvent.change(editor(), { target: { value: draft } })
    first.unmount()
    const second = mount()
    expect(editor().value).toBe(draft)
    second.unmount()
    expect(loadEditDraft(card.id)).toBeDefined()
    await clearLocalData(createMemoryStorage(), { keepUnsent: true })
    expect(loadEditDraft(card.id)).toBeUndefined()
  })
})
