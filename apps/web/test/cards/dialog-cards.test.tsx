import {
  bindingFrom,
  type CardT,
  cardNotice,
  composeDialogCard,
  composeSignInCard,
  editedHash,
  NATIVE_APPROVABLE_KINDS,
  SIGNIN_CODE_FIELD,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { pushApproveRefusal } from '../../src/features/cards/pushApprove.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { armed } from '../helpers/arm.ts'
import { LiveCard, renderWith, setup } from './helpers.tsx'

// The needs-you card for a Claude Code dialog (trust, MCP consent, login): one real button per option as read from the screen,
// the answered, pressing, nothing-pressed, closed and expired states, and the same hidden-character treatment as every card.
describe('dialog card', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const trustDialog = (over: Partial<WorkerDialogT> = {}): WorkerDialogT => ({
    id: 'k3Xv9QpT2mLw8ZrNa5HdBe',
    kind: 'trust',
    subject: '~/Documents/x',
    options: ['No, exit', 'Yes, I trust this folder'],
    cursor: 1,
    seen_at: iso(NOW),
    expires_at: iso(NOW + 900_000),
    ...over,
  })

  function dialogCard(d: WorkerDialogT = trustDialog(), over: Partial<CardT> = {}, madeAt = NOW): CardT {
    const card = composeDialogCard({
      card_id: `c_01JBF3V7Q8K2M4N6P8R0S${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
      dialog: d,
      thread_id: 'general',
      thread_name: 'General',
      now: madeAt,
    }) as CardT
    return { ...card, ...over }
  }

  const show = (card: CardT) => {
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const buttons = () => within(screen.getByTestId('dialog-buttons')).getAllByRole('button')

  describe('a waiting dialog card', () => {
    it('hidden characters in the folder and in the labels show as tokens, and are never raw', () => {
      show(dialogCard(trustDialog({ subject: '~/proj‮gpj​', options: ['No‮, exit', 'Yes⁠, I trust this folder'] })))
      const shown = screen.getByRole('article').textContent ?? ''
      for (const raw of ['‮', '​', '⁠']) expect(shown).not.toContain(raw)
      expect(screen.getByTestId('dialog-subject').textContent).toBe('~/proj⟦U+202E⟧gpj⟦U+200B⟧')
      expect(buttons()[0]?.textContent).toBe('No⟦U+202E⟧, exit')
      expect(buttons()[1]?.textContent).toBe('Yes⟦U+2060⟧, I trust this folder')
    })

    it('pressing an option sends one signed-card resolve carrying that index and the rendered hash', async () => {
      const card = dialogCard()
      const client = show(card)
      fireEvent.click(armed(buttons()[1] as HTMLElement))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      const f = client.sent.find((x) => x.type === 'card.resolve') as Record<string, unknown>
      expect(f).toMatchObject({ card_id: card.id, action: 'primary', choice: 1, payload_hash: card.payload_hash })
    })

    it('a double tap sends once', async () => {
      const card = dialogCard()
      const client = show(card)
      const spy = vi.spyOn(client, 'resolveCard')
      const b = buttons()[1] as HTMLElement
      fireEvent.click(armed(b))
      fireEvent.click(armed(b))
      await waitFor(() => expect(spy).toHaveBeenCalled())
      expect(spy).toHaveBeenCalledTimes(1)
    })
  })

  describe('the agent question card with a free-text option', () => {
    const ask = (over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
      trustDialog({
        id: 'Qq5Qm8ZtRx3Cw9PkNa2HdB',
        kind: 'agent_question',
        subject: 'Which color do you prefer?',
        options: ['Red', 'Blue', 'Other\u2026', 'Chat about this'],
        cursor: null,
        free_text: 2,
        ...over,
      })

    it('sends the choice and the owner words, trimmed, in one resolve; the text box is not a way to send anything else', async () => {
      const card = dialogCard(ask())
      const client = show(card)
      const box = screen.getByRole('textbox', { name: 'Other\u2026' }) as HTMLInputElement
      fireEvent.change(box, { target: { value: '  purple ' } })
      fireEvent.click(armed(screen.getByRole('button', { name: 'Send your answer' })))
      await waitFor(() => expect(client.sent.some((f) => f.type === 'card.resolve')).toBe(true))
      expect(client.sent.find((x) => x.type === 'card.resolve')).toMatchObject({
        card_id: card.id,
        action: 'primary',
        choice: 2,
        text: 'purple',
        payload_hash: card.payload_hash,
      })
    })
  })
})

// The generic menu card (a numbered menu the Mac read off a pane): the screen's text as read, one button per row, and one signed answer with that
// row's index.
describe('dialog generic', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const menu: WorkerDialogT = {
    id: 'Gm4Zq3LmWt5RcXvNa2KdBe',
    kind: 'generic_select',
    subject: 'Choose an output format ⏎ How should <b>it</b> be written? ‮ ⏎ 1. JSON: One object per row',
    options: ['JSON', 'CSV <img src=x>', 'Cancel'],
    cursor: null,
    seen_at: iso(NOW),
    expires_at: iso(NOW + 900_000),
  }
  const card = (over: Partial<CardT> = {}): CardT => ({
    ...(composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog: menu,
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT),
    ...over,
  })

  describe('the generic menu card', () => {
    it('a notification tap never approves a dialog card, and its notice is not the whole card', () => {
      const high = card()
      expect(high.risk).toBe('high')
      // the page's own rule for a notification Approve that opened the app (pushApprove.ts)
      expect(pushApproveRefusal(high, { config: null, nowMs: NOW })).toBe('kind')
      expect(NATIVE_APPROVABLE_KINDS).not.toContain('dialog')
      expect(cardNotice(high).complete).toBe(false)
    })
  })
})

// The card of several questions at once (the agent's AskUserQuestion tabs): every question with its options and its Other box, and ONE signed answer
// that carries a choice for each.
describe('dialog questions', () => {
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
    it('sends only once every question has an answer, as one resolve carrying all of them', async () => {
      const client = show(card())
      const resolve = vi.spyOn(client, 'resolveCard')
      pick('Color', 'Blue')
      pick('Size', 'Other…')
      fireEvent.change(within(group('Size')).getByRole('textbox'), { target: { value: 'discard this' } })
      pick('Size', 'Large')
      expect(send().disabled).toBe(true)
      pick('Shape', 'Round')
      expect(send().disabled).toBe(false)
      await act(async () => void fireEvent.click(armed(send())))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      const [, input] = resolve.mock.calls[0] as [string, Record<string, unknown>]
      expect(input.action).toBe('primary')
      expect(input.answers).toEqual([{ choice: 1 }, { choice: 1 }, { choice: 0 }])
      expect(input).not.toHaveProperty('choice')
      expect(input).not.toHaveProperty('text')
    })
  })
})

// The sign-in card: Claude's link, a box for the code and Send. The code goes in the card's signed edit and nowhere else.
describe('signin card', () => {
  const NOW = Date.now()
  const iso = (ms: number) => new Date(ms).toISOString()
  const URL_OK = 'https://claude.ai/oauth/authorize?code=true&state=abc123'
  const CODE = `abcDEF123_-#${'x'.repeat(150)}`

  function signInCard(over: Partial<CardT> = {}, retry = false): CardT {
    const card = composeSignInCard({
      card_id: `c_01JBF3V7Q8K2M4N6P8R0S${String(Math.floor(Math.random() * 99999)).padStart(5, '0')}`,
      prompt: { id: 'Hc4Pq9ZtLm2Xw7RvNa5KdB', url: URL_OK, thread: 'general', retry, expires_at: iso(NOW + 900_000) },
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT
    return { ...card, ...over }
  }
  const show = (card: CardT) => {
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const box = () => screen.getByRole('textbox', { name: 'Sign-in code' }) as HTMLInputElement
  const send = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement

  describe('the sign-in card', () => {
    it('Send signs the code as the card’s edit, trimmed, with the edited hash', async () => {
      const card = signInCard()
      const client = show(card)
      const resolve = vi.spyOn(client, 'resolveCard')
      fireEvent.change(box(), { target: { value: `  ${CODE}\n` } })
      expect(send().disabled).toBe(false)
      fireEvent.click(armed(send()))
      await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1))
      const edited = { fields: [{ key: SIGNIN_CODE_FIELD, value: CODE }] }
      expect(resolve).toHaveBeenCalledWith(card.id, {
        action: 'primary',
        payloadHash: card.payload_hash,
        edited,
        editedHash: editedHash(bindingFrom(card), edited),
      })
      // the fake client checks the edit as the real ledger does, so a card that refused it would stay pending
      await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull())
    })

    it('text that is not a code says so and cannot be sent, by the button or by Enter', () => {
      const client = show(signInCard())
      const resolve = vi.spyOn(client, 'resolveCard')
      fireEvent.change(box(), { target: { value: 'two words' } })
      expect(send().disabled).toBe(true)
      expect(box().getAttribute('aria-invalid')).toBe('true')
      expect(screen.getByText('A code is one piece with no spaces. Copy it again.')).toBeTruthy()
      fireEvent.submit(screen.getByTestId('signin-form'))
      expect(resolve).not.toHaveBeenCalled()
    })
  })
})

// Answer a card of several questions, hop to another thread before Send, come back. Through the real thread route.
describe('question answers thread hop', () => {
  const NOW = Date.now()
  it('the picks and the typed words of an unanswered question card survive a hop to another thread', async () => {
    const dialog: WorkerDialogT = {
      id: 'Tb5Qm8ZtRx3Cw9PkNa2HdB',
      kind: 'agent_question',
      subject: null,
      options: [],
      cursor: null,
      questions: [
        { header: 'Color', question: 'Which color?', options: ['Red', 'Blue'] },
        { header: 'Size', question: 'Which size?', options: ['Small', 'Other…'], free_text: 1 },
      ],
      seen_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + 900_000).toISOString(),
    }
    const card = composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T40A',
      dialog,
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT
    const client = setup({ cards: [card] })
    const other = client.store.getState().threads.find((t) => t.id !== 'general')?.id
    expect(other).toBeTruthy()
    const router = createMemoryRouter([{ path: '/t/:thread', element: <ThreadScreen /> }], {
      initialEntries: ['/t/general'],
    })
    render(
      <ClientProvider client={client}>
        <RouterProvider router={router} />
      </ClientProvider>,
    )
    const group = (h: string) => screen.findByRole('group', { name: new RegExp(`^${h}`) })
    const blue = async () => within(await group('Color')).getByRole('radio', { name: 'Blue' }) as HTMLInputElement
    fireEvent.click(await blue())
    fireEvent.click(within(await group('Size')).getByRole('radio', { name: 'Other…' }))
    fireEvent.change(within(await group('Size')).getByRole('textbox'), { target: { value: 'the one from last week' } })
    expect((await blue()).checked).toBe(true)
    await act(() => router.navigate(`/t/${other}`))
    expect(screen.queryByRole('group', { name: /^Color/ })).toBeNull()
    await act(() => router.navigate('/t/general'))
    expect((await blue()).checked).toBe(true)
    expect((within(await group('Size')).getByRole('textbox') as HTMLInputElement).value).toBe('the one from last week')
  })
})
