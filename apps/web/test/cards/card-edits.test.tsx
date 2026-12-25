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
import { loadEditDraft, resetEditDraftsForTests, saveEditDraft } from '../../src/features/cards/editDrafts.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { armed } from '../helpers/arm.ts'
import { installAlwaysVisible } from '../helpers/intersection.ts'
import { LiveCard, makeCard, renderWith, setup } from './helpers.tsx'

// What the owner picked or typed on a card and has not sent outlives the unmount a thread hop causes, and only for that card as it reads now.
describe('card answer drafts', () => {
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
})

describe('card edit copy', () => {
  let written: string[]
  beforeEach(() => {
    written = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async (t: string) => void written.push(t)) },
    })
  })
  afterEach(() => Reflect.deleteProperty(navigator, 'clipboard'))

  describe('CardView: Copy while editing', () => {
    it('copies the body currently visible in the editor, not the original', async () => {
      const card = makeCard()
      renderWith(<LiveCard id={card.id} />, setup({ cards: [card] }))
      await userEvent.click(armed(screen.getByRole('button', { name: 'Edit' })))
      const changed = 'Updated release notes 🌙 שלום'
      const box = screen.getByRole('textbox', { name: 'Message body' })
      fireEvent.change(box, { target: { value: changed } })
      await userEvent.click(armed(screen.getByRole('button', { name: /^More actions for/ })))
      await userEvent.click(armed(screen.getByRole('menuitem', { name: 'Copy' })))
      await waitFor(() => expect(written.length).toBe(1))
      expect(written[0]).toContain(changed)
      expect(written[0]).not.toContain('thanks for holding the room')
    })
  })

  describe('CardView: oversized body edit', () => {
    it('says the 20,000-character limit instead of sending an over-long body', async () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      const spy = vi.spyOn(client, 'resolveCard')
      renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Edit' })))
      fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: 'z'.repeat(20_001) } })
      await userEvent.click(armed(screen.getByRole('button', { name: /edited$/ })))
      expect((await screen.findByRole('alert')).textContent).toMatch(/20,000/)
      expect(spy).not.toHaveBeenCalled()
    })
  })
})

describe('card edit draft session end', () => {
  afterEach(() => resetEditDraftsForTests())

  describe('unsent card edit at session end', () => {
    it('is forgotten when local data is cleared (sign-out, revoke, 401)', async () => {
      saveEditDraft('card-1', { fields: {}, body: 'half-typed words' })
      expect(loadEditDraft('card-1')).toBeDefined()
      await clearLocalData(createMemoryStorage())
      expect(loadEditDraft('card-1')).toBeUndefined()
    })

    it('is forgotten when local data is cleared keeping unsent messages', async () => {
      saveEditDraft('card-2', { fields: {}, body: 'more words' })
      await clearLocalData(createMemoryStorage(), { keepUnsent: true })
      expect(loadEditDraft('card-2')).toBeUndefined()
    })
  })
})

describe('card edit survives remount', () => {
  describe('CardView: unsent edit across navigation', () => {
    it('restores the typed body after the card unmounts and mounts again', async () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      const first = renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
      const draft = 'Updated release notes 🌙 שלום'
      fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: draft } })
      first.unmount()
      renderWith(<LiveCard id={card.id} />, client)
      expect((screen.getByRole('textbox', { name: 'Message body' }) as HTMLTextAreaElement).value).toBe(draft)
    })

    it('forgets the draft after Cancel edit', async () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      const first = renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(screen.getByRole('button', { name: 'Edit' }))
      fireEvent.change(screen.getByRole('textbox', { name: 'Message body' }), { target: { value: 'gone' } })
      await userEvent.click(screen.getByRole('button', { name: 'Cancel edit' }))
      first.unmount()
      renderWith(<LiveCard id={card.id} />, client)
      expect(screen.queryByRole('textbox', { name: 'Message body' })).toBeNull()
    })
  })
})

// Issue #1767 (keyboard): a card's overflow button names its card, and focus lands on the card's status line when the
// card resolves. jsdom paints no :focus-visible, so these check document.activeElement and labels, not the ring.
describe('keyboard focus 1767', () => {
  describe('card keyboard focus (#1767)', () => {
    it('the thread does not scroll to the answered card, which would take the cards still waiting off the screen (#1769)', async () => {
      const card = makeCard()
      const client = setup({ cards: [card] })
      const focus = vi.spyOn(HTMLElement.prototype, 'focus')
      renderWith(<LiveCard id={card.id} />, client)
      await userEvent.click(armed(screen.getByRole('button', { name: 'Kill draft' })))
      await waitFor(() => expect(document.activeElement?.hasAttribute('data-card-status')).toBe(true))
      const status = focus.mock.contexts.indexOf(document.activeElement)
      const how = focus.mock.calls[status]
      focus.mockRestore()
      expect(how).toEqual([{ preventScroll: true }])
    })
  })
})

// A double tap on Allow in a card's Details: the first tap answers and the card folds, the second lands on what moved under it. In
// the thread that is the message box's Stop, in the same place, and it stopped the agent (seen in the Mac's own web engine).
describe('sheet double tap', () => {
  let t = 1000
  beforeEach(() => {
    vi.spyOn(armClock, 'now').mockImplementation(() => t)
    vi.spyOn(armClock, 'lag').mockReturnValue(0)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const press = (el: Element, detail = 1) => {
    if (detail > 0) fireEvent.pointerDown(el)
    fireEvent.click(el, { detail })
  }

  it.each(['Allow', 'Details'])(
    'the second tap of a double tap on %s with Details open hits nothing that moved under it',
    async (name) => {
      const card = {
        seen: { finds: [] },
        ...composePermissionCard({
          request: {
            request_id: 'abcde',
            tool_name: 'Bash',
            description: 'Push',
            input_preview: '{"command": "git push"}',
          },
          card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4G0',
          thread_id: 'general',
          now: Date.now(),
          client_version: '2.1.312',
        }),
      }
      const stop = vi.fn()
      renderWith(
        <>
          <LiveCard id={card.id} />
          <button type="button" onClick={stop}>
            Stop
          </button>
        </>,
        setup({ cards: [card] }),
      )
      press(await screen.findByTestId('permission-open'))
      await screen.findByTestId('permission-details')
      t += ARM_MS
      const button = screen.getAllByRole('button').find((b) => b.textContent?.trim() === name)
      press(button as Element)
      await waitFor(() => expect(screen.queryByTestId('permission-details')).toBeNull())
      const under = screen.getByText('Stop')
      t += ARM_MS - 1
      press(under)
      expect(stop).not.toHaveBeenCalled()
      // made in time, but a busy page handles it late: when it was made is what counts
      t += 300
      vi.mocked(armClock.lag).mockReturnValue(300)
      press(under)
      expect(stop).not.toHaveBeenCalled()
      vi.mocked(armClock.lag).mockReturnValue(0)
      t -= 300
      press(under, 0) // the keyboard and a screen reader are no second tap
      expect(stop).toHaveBeenCalledTimes(1)
      t += 1
      press(under)
      expect(stop).toHaveBeenCalledTimes(2)
    },
  )
})

// #2232: the page that sent a decision hides the card's buttons ("Sending…") until the card leaves `pending`. The relay sends no
// update when it takes the tap, so when it later puts the card back (the Mac never took the decision, or refused it) this page
// sees pending to pending: it kept "Sending…" for good and the card could not be decided again here.
describe('card put back same page', () => {
  /** A card on screen whose tap the relay took and the Mac has not answered. */
  async function tapped(button: RegExp) {
    const card = makeCard()
    const client = setup({ cards: [card] })
    const resolve = vi.spyOn(client, 'resolveCard').mockResolvedValue()
    renderWith(<LiveCard id={card.id} />, client)
    fireEvent.click(armed(await screen.findByRole('button', { name: button })))
    await waitFor(() => expect(screen.getByTestId('collapse-line').textContent).toMatch(/(Sending|Stopping)…/))
    expect(resolve).toHaveBeenCalledTimes(1)
    return { card, client, resolve }
  }

  describe('a card put back to pending on the page that decided it', () => {
    it.each([/^Send/, /Kill draft/])('offers its buttons again after %s, and a new tap is sent', async (button) => {
      const { card, client, resolve } = await tapped(button)
      act(() => client.emit('card.update', { card_id: card.id, state: 'pending', reason: 'resolve_rejected' }))
      expect(screen.queryByTestId('collapse-line')).toBeNull()
      fireEvent.click(armed(await screen.findByRole('button', { name: /^Send/ })))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
    })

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

    it('stays "Sending…" for another card put back, and for an update that only repeats the state', async () => {
      const { card, client } = await tapped(/^Send/)
      act(() => client.emit('card.update', { card_id: makeCard().id, state: 'pending', reason: 'resolve_rejected' }))
      act(() => client.emit('card.update', { card_id: card.id, state: 'pending' }))
      expect(screen.getByTestId('collapse-line').textContent).toContain('Sending…')
    })

    // The page was offline (a laptop asleep) for longer than the relay keeps frames: the update is gone, only `ready` tells.
    const ready = (client: Awaited<ReturnType<typeof tapped>>['client'], open_cards: CardT[]) =>
      act(() =>
        client.emit('ready', {
          session_id: 'sess_1',
          policy: { max_frame_bytes: 1, ping_ms: 1 },
          server_seq: 1,
          presence: client.store.getState().presence,
          open_cards,
        }),
      )

    it.each([/^Send/, /Kill draft/])(
      'offers its buttons again after %s when a new `ready` lists it as open',
      async (button) => {
        const { card, client, resolve } = await tapped(button)
        ready(client, [makeCard(), card])
        expect(screen.queryByTestId('collapse-line')).toBeNull()
        fireEvent.click(armed(await screen.findByRole('button', { name: /^Send/ })))
        await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
      },
    )

    it('stays "Sending…" when a new `ready` does not list it: the decision is still on its way', async () => {
      const { client } = await tapped(/^Send/)
      ready(client, [makeCard()])
      ready(client, [])
      expect(screen.getByTestId('collapse-line').textContent).toContain('Sending…')
    })
  })
})
