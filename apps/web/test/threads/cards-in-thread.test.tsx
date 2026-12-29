import { type CardT, composeDialogCard, type MessageT, type WorkerDialogT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetEditDrafts, saveEditDraft } from '../../src/features/cards/editDrafts.ts'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import type { FindRequest } from '../../src/features/find/ThreadFind.tsx'
import { lastReplyText } from '../../src/features/native/companion.ts'
import { resetFailedTaps, shownChoicesIds } from '../../src/features/threads/ChoiceButtons.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { withoutGuess } from '../../src/lib/cardCache.ts'
import { ClientProvider, NoAnswerError, TalosClientError } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { LiveCard, makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { armed } from '../helpers/arm.ts'

// Cards that wait at the end fold into one line when the owner sends something, and only the owner opens them again (cardsFold.tsx).
// jsdom has no layout: what is drawn is read from the row's class, and where things land is proved in a real engine.
describe('cards fold', () => {
  afterEach(() => {
    resetEditDrafts()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  const at = (n: number) => new Date(Date.UTC(2026, 9, 1, 12, n)).toISOString()
  const msg = (id: string, author: 'agent' | 'owner', seq?: number): MessageT => ({
    id: `m_${id}`,
    thread_id: 'general',
    author,
    kind: 'text',
    text: id,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: at(seq ?? 50),
    ...(seq === undefined ? {} : { seq }),
  })
  const card = (title: string, over: Partial<CardT> = {}): CardT => ({
    ...makeCard({ title, primary_label: `Send ${title}`, ...over }),
    created_at: at(30),
  })

  async function open(cards: CardT[]) {
    const client = setup({ cards })
    client.store.setState((s) => ({ ...s, messages: { general: [msg('old', 'agent', 1)] } }))
    const ref = createRef<HTMLDivElement>()
    const thread = (visit: number, find?: FindRequest) => (
      <ClientProvider client={client}>
        <MemoryRouter>
          <Timeline threadId="general" visit={visit} scrollRef={ref} onOpenItem={vi.fn()} find={find} />
        </MemoryRouter>
      </ClientProvider>
    )
    const { rerender } = render(thread(1))
    await screen.findAllByRole('button', { name: /^Send / })
    const rows = (f: (m: MessageT[]) => MessageT[]) =>
      act(() => client.store.setState((s) => ({ ...s, messages: { general: f(s.messages.general ?? []) } })))
    return {
      openAgain: () => rerender(thread(2)),
      find: (on: boolean) =>
        rerender(thread(1, on ? { ask: 1, host: null, phone: false, onClose: vi.fn() } : undefined)),
      client,
      add: (c: CardT) => act(() => client.store.setState((s) => ({ ...s, cards: [...s.cards, c] }))),
      send() {
        rows((m) => [...m, msg('mine', 'owner')])
        rows((m) => m.map((x) => (x.id === 'm_mine' ? msg('mine', 'owner', 2) : x)))
      },
      sendMore: () => rows((m) => [...m, { ...msg('more', 'owner'), created_at: at(58) }]),
      answer: () => rows((m) => [...m, msg('answer', 'agent', 3)]),
    }
  }
  const shown = (c: CardT) => document.getElementById(`card-${c.id}`)?.closest('.hidden') === null
  const line = () => screen.queryByTestId('folded-cards')

  describe('cards that wait at the end, when the owner sends something', () => {
    it('an "Allow once" stays open: the command waits for it', async () => {
      const once = card('C', { payload: { v: 1, action_rule: { rule: 'deploy', key: 'k', kind: 'ask' } } })
      const plain = card('D', { payload: { v: 1 } })
      const t = await open([card('A'), once, plain])
      t.send()
      expect(line()?.textContent).toBe('2 cards are waiting')
      expect([once, plain].map(shown)).toEqual([true, false])
    })

    it('a card with an edit that is not sent stays open', async () => {
      const a = card('A')
      const b = card('B')
      const t = await open([a, b])
      saveEditDraft(a.id, { fields: {}, body: 'half a' })
      t.send()
      expect([a, b].map(shown)).toEqual([true, false])
      expect(line()?.textContent).toBe('1 card is waiting')
    })
  })
})

// Tap-to-answer buttons under an agent message: which message shows them, what a tap sends, what Other does, and that a choice
// is only ever text.
describe('choice buttons', () => {
  afterEach(() => {
    cleanup()
    resetFailedTaps()
    useComposerStore.setState(useComposerStore.getInitialState(), true)
  })

  let n = 0
  const msg = (over: Partial<MessageT> = {}): MessageT => {
    n += 1
    return {
      id: `m_01JBF3V7Q8K2M4N6P8R0S${String(n).padStart(5, '0')}`,
      thread_id: 'general',
      author: 'agent',
      kind: 'text',
      text: 'Shall I go on?',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-11-30T15:00:00.000Z',
      choices: ['Yes', 'No'],
      ...over,
    } as MessageT
  }

  function mount(m: MessageT, open = true) {
    const client = setup({}) as FakeClient
    const send = vi.spyOn(client, 'sendMessage')
    const ui = (
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MetaProvider store={createMetaStore()}>
            <MessageView
              message={m}
              cards={[]}
              inbox={[]}
              onOpenImage={() => {}}
              onOpenItem={() => {}}
              choicesOpen={open}
            />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>
    )
    render(ui)
    return { client, send }
  }

  describe('the buttons', () => {
    it('a tap sends exactly the choice, as a reply to that message, once even when tapped twice', async () => {
      const m = msg()
      const { send } = mount(m)
      send.mockImplementation(() => new Promise(() => {})) // still in flight
      const yes = screen.getByRole('button', { name: 'Yes' })
      fireEvent.click(armed(yes))
      fireEvent.click(armed(yes))
      fireEvent.click(armed(screen.getByRole('button', { name: 'No' })))
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
      expect(send).toHaveBeenCalledWith({ threadId: 'general', text: 'Yes', replyTo: m.id })
    })

    it('a card row from the history has no number: the question before it stays open and stays the newest reply', () => {
      const q = msg({ seq: 1 })
      const card = { ...msg({ id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4V9', kind: 'card' }), choices: undefined } as MessageT
      expect(shownChoicesIds([q, card], true)).toEqual([q.id])
      expect(lastReplyText({ general: [q, card] }, 'general').text).toBe('Shall I go on?') // the Mac's popup
      expect(shownChoicesIds([q, { ...card, seq: 2 }], true)).toEqual([])
    })

    it('a choice is drawn and sent as plain text, never a link or markup', () => {
      const evil = '[x](javascript:alert(1))'
      const { send } = mount(msg({ choices: [evil, '<img src=x onerror=alert(1)>'] }))
      const box = screen.getByTestId('msg-choices')
      expect(box.querySelector('a, img')).toBeNull()
      expect(screen.getByRole('button', { name: evil }).textContent).toBe(evil)
      fireEvent.click(armed(screen.getByRole('button', { name: evil })))
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: evil }))
    })
  })
})

// A photo or file added to the answer of the agent's question card: it goes inside the signed answer, never to a card that cannot take it,
// and is never lost when the owner answers another way.
describe('question files', () => {
  afterEach(resetComposer)

  const NOW = Date.now()
  const question = (over: Partial<WorkerDialogT> = {}): CardT =>
    composeDialogCard({
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      dialog: {
        id: 'askf01JBF3V7Q8K2M4N6P8R0S2T4V6',
        kind: 'agent_question',
        subject: 'Which colour?',
        options: ['Red', 'Blue', 'Other\u2026'],
        cursor: null,
        free_text: 2,
        seen_at: new Date(NOW).toISOString(),
        expires_at: new Date(NOW + 900_000).toISOString(),
        ...over,
      },
      thread_id: 'general',
      thread_name: 'General',
      now: NOW,
    }) as CardT

  function show() {
    const card = question()
    const client = setup({ cards: [card] })
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const photo = (name = 'wall.png') => new File(['picture'], name, { type: 'image/png' })
  const add = (...files: File[]) => fireEvent.change(screen.getByTestId('question-files-input'), { target: { files } })
  const send = () => screen.getByRole('button', { name: 'Send your answer' }) as HTMLButtonElement
  const ready = () => waitFor(() => expect(send().disabled).toBe(false))
  const inMessageBox = () => (useComposerStore.getState().chips.general ?? []).map((c) => c.name)

  describe('adding a photo or file to an answer', () => {
    it('sends the typed answer and pasted file together', async () => {
      const client = show()
      const box = screen.getByRole('textbox', { name: 'Other\u2026' })
      fireEvent.change(box, { target: { value: 'like this' } })
      fireEvent.paste(box, { clipboardData: { files: [photo()] } })
      await screen.findByText('wall.png')
      await ready()
      fireEvent.click(armed(send()))
      await waitFor(() =>
        expect(client.sent.find((f) => f.type === 'card.resolve')).toMatchObject({
          text: 'like this',
          attachments: [{ name: 'wall.png' }],
        }),
      )
    })
    it('waits for the upload, and says so when one fails, so an answer never goes without its file', async () => {
      const client = setup({ cards: [question()] })
      let fail: (e: Error) => void = () => {}
      vi.spyOn(client, 'uploadMedia').mockReturnValue(new Promise((_, no) => (fail = no)))
      renderWith(<LiveCard id={question().id} />, client)
      fireEvent.change(screen.getByRole('textbox', { name: 'Other\u2026' }), { target: { value: 'like this' } })
      add(photo())
      expect(send().disabled).toBe(true)
      await act(async () => fail(new Error('no')))
      expect(send().disabled).toBe(true)
      expect(screen.getByText('Retry the file that did not upload, or remove it.')).toBeTruthy()
    })
  })

  describe('a file that did not go with the answer is kept', () => {
    it('a question that closes first: the photo moves to the message box', async () => {
      const client = show()
      add(photo())
      await ready()
      act(() =>
        client.store.setState((s) => ({ ...s, cards: s.cards.map((c) => ({ ...c, state: 'expired' as const })) })),
      )
      await waitFor(() => expect(inMessageBox()).toEqual(['wall.png']))
    })
  })

  // Taking the answer is the Mac's word, not the relay's: what becomes of the files is decided by how the card ends.
  describe('an answer that left with its file', () => {
    type End = Pick<CardT, 'state'> & Partial<CardT>
    const at = new Date(NOW).toISOString()
    const done = (text: string): End => ({ state: 'done', result: { ok: true, text, at } })
    const lost = () => new NoAnswerError('internal', 'Connection lost')
    const end = (client: FakeClient, how: End) =>
      act(async () =>
        client.store.setState((s) => ({ ...s, cards: s.cards.map((c) => ({ ...withoutGuess(c), ...how })) })),
      )
    const notice = () => useComposerStore.getState().notices.general

    /** Sends the added files; `reply` is what the send comes to (the relay's yes when left out). The card stays as it was. */
    async function sendWith(names: string[], reply?: Error, client = show()): Promise<FakeClient> {
      const resolve = vi.spyOn(client, 'resolveCard')
      if (reply) resolve.mockRejectedValue(reply)
      else resolve.mockResolvedValue(undefined)
      add(...names.map(photo))
      await waitFor(() => expect(screen.getAllByTestId('chip')).toHaveLength(names.length))
      await ready()
      await act(async () => void fireEvent.click(armed(send())))
      await waitFor(() => expect(resolve).toHaveBeenCalled())
      return client
    }

    it('another device answered first: the file here did not go, so it is kept', async () => {
      const client = await sendWith(['wall.png'], lost())
      await end(client, done('Answer sent'))
      expect(inMessageBox()).toEqual(['wall.png'])
    })

    it('only some files reached the Mac: none is dropped without a word', async () => {
      const client = await sendWith(['a.png', 'b.png'])
      await end(client, done('Answer sent with 1 file'))
      expect(inMessageBox()).toEqual(['a.png', 'b.png'])
      expect(notice()).toMatch(/Not every photo or file.*message box/)
    })

    it('a second try is refused because the first one, whose yes was lost, went: only what that one held is gone', async () => {
      const client = await sendWith(['a.png'], lost())
      fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' }))
      await sendWith(['b.png', 'c.png'], new TalosClientError('card_not_pending'), client)
      await end(client, done('Answer sent with 1 file'))
      expect(inMessageBox()).toEqual(['b.png', 'c.png'])
    })
  })
})
