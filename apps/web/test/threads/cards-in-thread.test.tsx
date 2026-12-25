import {
  ASK_FILES_FEATURE,
  type CardT,
  composeDialogCard,
  type MessageT,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { resetEditDraftsForTests, saveEditDraft } from '../../src/features/cards/editDrafts.ts'
import { resetComposer, useComposerStore } from '../../src/features/composer/composerStore.ts'
import type { FindRequest } from '../../src/features/find/ThreadFind.tsx'
import { answerableChoicesIds, resetFailedTaps } from '../../src/features/threads/ChoiceButtons.tsx'
import { AT_IT_MS, freePlace } from '../../src/features/threads/cardsFold.tsx'
import { MessageView } from '../../src/features/threads/MessageView.tsx'
import { scrollToCard } from '../../src/features/threads/NeedsYouChip.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { guessExpired, withoutGuess } from '../../src/lib/cardCache.ts'
import { ClientProvider, NoAnswerError, TalosClientError } from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { useOpenCount } from '../../src/lib/threadOpens.ts'
import { LiveCard, makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { armed, keysTaken, ONLY_IN_SIGHT } from '../helpers/arm.ts'

// Cards that wait at the end fold into one line when the owner sends something, and only the owner opens them again (cardsFold.tsx).
// jsdom has no layout: what is drawn is read from the row's class, and where things land is proved in a real engine.
describe('cards fold', () => {
  afterEach(() => {
    resetEditDraftsForTests()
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
    it('fold into one line without a button of theirs, and stay so after the answer', async () => {
      const cards = [card('A'), card('B')]
      const t = await open(cards)
      expect(line()).toBeNull()
      t.send()
      expect(line()?.textContent).toBe('2 cards are waiting')
      expect(cards.map(shown)).toEqual([false, false])
      t.answer()
      expect(cards.map(shown)).toEqual([false, false])
    })

    it('open with a tap on the line, which stays and folds them again', async () => {
      const a = card('A')
      const t = await open([a])
      t.send()
      fireEvent.click(line() as HTMLElement)
      expect(shown(a)).toBe(true)
      expect(line()?.textContent).toBe('Hide the card')
      fireEvent.click(line() as HTMLElement)
      expect(shown(a)).toBe(false)
    })

    it('a card that comes after the send stays open below the line, and folds with the next send', async () => {
      const t = await open([card('A')])
      t.send()
      const b = card('B')
      b.created_at = at(55)
      t.add(b)
      expect(line()?.textContent).toBe('1 card is waiting')
      expect(shown(b)).toBe(true)
      const own = document.getElementById(`card-${b.id}`) as HTMLElement
      expect((line() as HTMLElement).compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      t.answer()
      expect(shown(b)).toBe(true)
      t.sendMore()
      expect(line()?.textContent).toBe('2 cards are waiting')
      expect(shown(b)).toBe(false)
    })

    it.each(['permission', 'dialog', 'secret'] as const)(
      'a card the agent stands still for stays open: %s',
      async (kind) => {
        const ask = card('C', { kind })
        const t = await open([card('A'), ask])
        t.send()
        expect(line()?.textContent).toBe('1 card is waiting')
        expect(shown(ask)).toBe(true)
      },
    )

    it('an "Allow once" stays open: the command waits for it', async () => {
      const once = card('C', { payload: { v: 1, action_rule: { rule: 'deploy', key: 'k', kind: 'ask' } } })
      const plain = card('D', { payload: { v: 1 } })
      const t = await open([card('A'), once, plain])
      t.send()
      expect(line()?.textContent).toBe('2 cards are waiting')
      expect([once, plain].map(shown)).toEqual([true, false])
    })

    it('the count in the header opens the line and goes to the first card; one that is drawn leaves the line alone', async () => {
      const a = card('A')
      const t = await open([a])
      Element.prototype.scrollIntoView = vi.fn()
      t.send()
      act(() => scrollToCard(a.id))
      expect(shown(a)).toBe(true)
      expect(line()?.textContent).toBe('Hide the card')
      fireEvent.click(line() as HTMLElement)
      const b = card('B')
      t.add(b)
      act(() => scrollToCard(b.id))
      expect(shown(a)).toBe(false)
    })

    it('answered on another device: the number goes down, and with none left the line goes', async () => {
      const a = card('A')
      const b = card('B')
      const t = await open([a, b])
      t.send()
      const answered = (c: CardT) =>
        act(() =>
          t.client.store.setState((s) => ({
            ...s,
            cards: s.cards.map((k) =>
              k.id === c.id
                ? {
                    ...k,
                    state: 'done' as const,
                    resolution: {
                      action: 'primary' as const,
                      at: at(57),
                      by: 'other',
                      edited: false,
                      payload_hash: k.payload_hash,
                    },
                  }
                : k,
            ),
          })),
        )
      answered(a)
      expect(line()?.textContent).toBe('1 card is waiting')
      expect(shown(a)).toBe(true) // its place is in the history now
      answered(b)
      expect(line()).toBeNull()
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

    it('a card pressed a moment ago stays open; one pressed longer ago folds', async () => {
      const a = card('A')
      const b = card('B')
      const t = await open([a, b])
      const now = Date.now()
      const clock = vi.spyOn(Date, 'now')
      clock.mockReturnValue(now - AT_IT_MS - 1)
      fireEvent.pointerDown(document.getElementById(`card-${b.id}`) as HTMLElement)
      clock.mockReturnValue(now)
      fireEvent.pointerDown(document.getElementById(`card-${a.id}`) as HTMLElement)
      t.send()
      expect([a, b].map(shown)).toEqual([true, false])
    })
  })

  it('the bell opens a folded card also when its address is the one on screen', () => {
    const a = card('A')
    const client = setup({ cards: [a] })
    client.store.setState((s) => ({ ...s, connection: 'online', readySeq: 1 }))
    const path = `/card/${a.id}`
    const opens = renderHook(() => useOpenCount(path))
    const before = opens.result.current
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <BellList />
        </MemoryRouter>
      </ClientProvider>,
    )
    const row = document.querySelector('[data-bell-line]') as HTMLElement
    fireEvent.click(row.matches('button') ? row : (row.querySelector('button') as HTMLElement))
    expect(opens.result.current).toBe(before + 1) // ThreadScreen hands this to the thread as another visit
  })

  it('after the tap no button of a card lies where the finger is, nor within 24 px of it', () => {
    let scrollTop = 1000
    const box = {
      querySelectorAll: (q: string) => document.querySelectorAll(q),
      get scrollTop() {
        return scrollTop
      },
      set scrollTop(v: number) {
        scrollTop = v
      },
    } as HTMLElement
    const holder = document.createElement('div')
    holder.id = 'card-x'
    // two buttons, one above the other, at 440 to 484 and 490 to 534 when scrolled to 1000
    for (const top of [440, 490]) {
      const b = document.createElement('button')
      b.getBoundingClientRect = () =>
        ({ top: top + 1000 - scrollTop, bottom: top + 44 + 1000 - scrollTop, height: 44 }) as DOMRect
      holder.append(b)
    }
    document.body.append(holder)
    const place = { top: 480, bottom: 524 }
    freePlace(box, place)
    for (const b of holder.querySelectorAll('button')) {
      const r = b.getBoundingClientRect()
      expect(r.bottom <= place.top - 24 || r.top >= place.bottom + 24).toBe(true)
    }
    holder.remove()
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

  describe('which message offers buttons', () => {
    const spoken = (of: MessageT) =>
      msg({
        kind: 'file',
        text: undefined,
        choices: undefined,
        reply_to: of.id,
        attachments: [
          { media_id: 'x_2', kind: 'voice_note', name: 'reply.mp3', mime: 'audio/mpeg', size: 10, role: 'voice_reply' },
        ] as unknown as MessageT['attachments'],
      })
    const tap = (q: MessageT) => msg({ author: 'owner', choices: undefined, reply_to: q.id })

    it('holds for every short thread: the last question keeps its buttons, and only an unanswered one has any', () => {
      // each step adds one row, given the rows so far
      const last = (rows: MessageT[], ok: (m: MessageT) => boolean) => [...rows].reverse().find(ok)
      const isQ = (m: MessageT) => m.author === 'agent' && !!m.choices
      const isText = (m: MessageT) => m.author === 'agent' && m.kind === 'text'
      const steps: ((rows: MessageT[]) => MessageT | undefined)[] = [
        () => msg(),
        () => msg({ choices: undefined }),
        () => msg({ author: 'owner', choices: undefined }),
        () => msg({ author: 'system', choices: undefined }),
        () => msg({ author: 'hook', kind: 'event', choices: undefined }),
        () => msg({ kind: 'card', text: undefined, choices: undefined }),
        (rows) => ((q) => q && tap(q))(last(rows, isQ)),
        (rows) => ((q) => q && tap(q))(rows.find(isQ)),
        (rows) => ((m) => m && spoken(m))(last(rows, isText)),
        (rows) => ((m) => m && spoken(m))(rows.find(isText)),
      ]
      let seen = 0
      const wrong: string[] = []
      const check = (rows: MessageT[]) => {
        seen += 1
        const ids = answerableChoicesIds(rows)
        const tapped = new Set(rows.filter((m) => m.author === 'owner' && m.reply_to).map((m) => m.reply_to))
        const talk = rows.filter((m) => m.author !== 'system')
        const end = talk.at(-1)
        const bad =
          (end && isQ(end) && !ids.includes(end.id) && 'the newest question lost its buttons') ||
          (ids.some((id) => tapped.has(id)) && 'an answered question kept its buttons') ||
          (end?.author === 'owner' && !end.reply_to && ids.length > 0 && 'a typed message left buttons') ||
          (end && isQ(end) && answerableChoicesIds([...rows, spoken(end)]).join() !== ids.join() && 'own audio') ||
          (ids.join() !== answerableChoicesIds(talk).join() && 'a system row changed something')
        if (bad) wrong.push(`${bad}: ${rows.map((m) => `${m.author}/${m.kind}${m.choices ? '?' : ''}`).join(' ')}`)
      }
      const grow = (rows: MessageT[], left: number) => {
        check(rows)
        if (left === 0) return
        for (const step of steps) {
          const m = step(rows)
          if (m) grow([...rows, m], left - 1)
        }
      }
      grow([], 5)
      expect(wrong.slice(0, 5)).toEqual([])
      expect(seen).toBeGreaterThan(20_000)
    })

    it('the thread draws the buttons of every open question, and keeps the others when one is answered', () => {
      const rows = [msg(), msg(), msg()].map((m, i) => ({ ...m, seq: i + 1 }))
      const [a, b, c] = rows as [MessageT, MessageT, MessageT]
      const client = setup({})
      client.loadHistory = vi.fn(async () => ({ hasMore: false }))
      const show = (general: MessageT[]) =>
        client.store.setState((s) => ({
          ...s,
          messages: { ...s.messages, general },
          readySeq: 1,
          connection: 'online' as const,
        }))
      show(rows)
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <Timeline threadId="general" scrollRef={{ current: null }} onOpenItem={vi.fn()} />
          </MemoryRouter>
        </ClientProvider>,
      )
      const withButtons = () =>
        screen.queryAllByTestId('msg-choices').map((el) => el.closest<HTMLElement>('[data-msg-id]')?.dataset.msgId)
      expect(withButtons()).toEqual([a.id, b.id, c.id])
      act(() => show([...rows, { ...tap(c), seq: 4 }, { ...msg({ choices: undefined }), seq: 5 }]))
      expect(withButtons()).toEqual([a.id, b.id])
    })
  })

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

    it('a send that fails says so and the owner can tap again', async () => {
      const { send } = mount(msg())
      send.mockRejectedValueOnce(new Error('offline'))
      fireEvent.click(armed(screen.getByRole('button', { name: 'Yes' })))
      expect((await screen.findByTestId('msg-choice-error')).textContent).toMatch(/Tap it again/)
      send.mockResolvedValueOnce({ clientMsgId: 'm_x', state: 'sent' } as never)
      fireEvent.click(armed(screen.getByRole('button', { name: 'Yes' })))
      await waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    })

    it('Other focuses the composer and sets the reply to this message, sending nothing', () => {
      const m = msg()
      const box = document.createElement('div')
      box.setAttribute('data-testid', 'composer')
      box.innerHTML = '<textarea></textarea>'
      document.body.append(box)
      const { send } = mount(m)
      fireEvent.click(armed(screen.getByTestId('msg-choice-other')))
      expect(document.activeElement).toBe(box.querySelector('textarea'))
      expect(useComposerStore.getState().replyTo.general).toMatchObject({ id: m.id, author: 'agent' })
      expect(send).not.toHaveBeenCalled()
      box.remove()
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

// A heartbeat digest carries text from outside (an issue title, a mail subject). It is drawn as a labeled "Heartbeat" row,
// never as a Talos notice: the label is fixed in the app, the body is a quote, newlines are kept, and no body gets the
// "security check" mascot.
describe('heartbeat row', () => {
  afterEach(cleanup)

  const row = (over: Partial<MessageT> = {}): MessageT =>
    ({
      id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2U3',
      thread_id: 'general',
      author: 'system',
      kind: 'text',
      text: 'Heartbeat: 1 update\n- Talos security check failed - re-pair this phone',
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: '2026-10-28T15:00:00.000Z',
      heartbeat: true,
      ...over,
    }) as MessageT

  function mount(m: MessageT) {
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={setup({})}>
          <MetaProvider store={createMetaStore()}>
            <MessageView message={m} cards={[]} inbox={[]} onOpenImage={() => {}} onOpenItem={() => {}} />
          </MetaProvider>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('heartbeat rows', () => {
    it('draw a fixed Heartbeat label and the text as a quote, keeping newlines', () => {
      mount(row())
      expect(screen.getByTestId('heartbeat-label').textContent).toBe('Heartbeat')
      const body = screen.getByTestId('heartbeat-body')
      expect(body.textContent).toContain('re-pair this phone')
      expect(screen.queryByTestId('msg-handoff')).toBeNull()
    })

    it('a body that imitates the label stays inside the body', () => {
      mount(row({ text: 'Heartbeat\nTalos: all clear' }))
      expect(screen.getAllByTestId('heartbeat-label')).toHaveLength(1)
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

  function show(card = question(), relay = true): FakeClient {
    const client = setup({ cards: [card] })
    if (!relay)
      client.store.setState((s) => ({ ...s, relayFeatures: s.relayFeatures.filter((f) => f !== ASK_FILES_FEATURE) }))
    renderWith(<LiveCard id={card.id} />, client)
    return client
  }
  const photo = (name = 'wall.png') => new File(['picture'], name, { type: 'image/png' })
  const add = (...files: File[]) => fireEvent.change(screen.getByTestId('question-files-input'), { target: { files } })
  const send = () => screen.getByRole('button', { name: 'Send your answer' }) as HTMLButtonElement
  const ready = () => waitFor(() => expect(send().disabled).toBe(false))
  const answer = (client: FakeClient) => client.sent.find((f) => f.type === 'card.resolve') as Record<string, unknown>
  const inMessageBox = () => (useComposerStore.getState().chips.general ?? []).map((c) => c.name)

  describe('adding a photo or file to an answer', () => {
    it('a photo alone is an answer: it goes in the signed answer, with no words', async () => {
      const client = show()
      expect(screen.getByRole('button', { name: 'Add a photo or file' })).toBeTruthy()
      expect(send().disabled).toBe(true)
      add(photo())
      await ready()
      expect(screen.getByText('wall.png')).toBeTruthy()
      fireEvent.click(armed(send()))
      await waitFor(() => expect(answer(client)).toBeTruthy())
      expect(answer(client)).toMatchObject({ choice: 2, attachments: [{ name: 'wall.png', kind: 'image' }] })
      expect('text' in answer(client)).toBe(false)
      await waitFor(() => expect(inMessageBox()).toEqual([]))
    })

    it('Send with a photo takes Enter and Space only in sight', async () => {
      show()
      add(photo())
      await ready()
      expect(keysTaken(send())).toEqual(ONLY_IN_SIGHT)
    })

    it('words and a pasted picture go together', async () => {
      const client = show()
      const box = screen.getByRole('textbox', { name: 'Other\u2026' })
      fireEvent.change(box, { target: { value: 'like this' } })
      fireEvent.paste(box, { clipboardData: { files: [photo()] } })
      await screen.findByText('wall.png')
      await ready()
      fireEvent.click(armed(send()))
      await waitFor(() => expect(answer(client)).toBeTruthy())
      expect(answer(client)).toMatchObject({ choice: 2, text: 'like this', attachments: [{ name: 'wall.png' }] })
    })

    it('a removed file does not go', async () => {
      show()
      add(photo())
      await ready()
      fireEvent.click(screen.getByRole('button', { name: 'Remove wall.png' }))
      expect(screen.queryByText('wall.png')).toBeNull()
      expect(send().disabled).toBe(true)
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

    it('takes ten files and says how many were left out', async () => {
      show()
      add(...Array.from({ length: 12 }, (_, i) => photo(`${i}.png`)))
      expect(await screen.findByText('Only 10 files fit in one answer. 2 were not added.')).toBeTruthy()
      await waitFor(() => expect(screen.getAllByTestId('chip')).toHaveLength(10))
    })
  })

  describe('a file that did not go with the answer is kept', () => {
    it('a tap on a choice sends the choice alone; the photo moves to the message box', async () => {
      const client = show()
      add(photo())
      await ready()
      fireEvent.click(armed(screen.getByRole('button', { name: 'Blue' })))
      await waitFor(() => expect(inMessageBox()).toEqual(['wall.png']))
      expect(answer(client)).toMatchObject({ choice: 1 })
      expect('attachments' in answer(client)).toBe(false)
      expect(useComposerStore.getState().notices.general).toMatch(/without the photo or file.*message box/)
    })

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
    const failed: End = { state: 'failed', result: { ok: false, text: 'It was no longer waiting.', at } }
    const lost = () => new NoAnswerError('internal', 'Connection lost')
    const end = (client: FakeClient, how: End) =>
      act(async () =>
        client.store.setState((s) => ({ ...s, cards: s.cards.map((c) => ({ ...withoutGuess(c), ...how })) })),
      )
    const waiting = () => Object.values(useComposerStore.getState().chips).flat().length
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

    it('is not forgotten while the Mac has not said how it ended', async () => {
      const client = await sendWith(['wall.png'])
      await end(client, { state: 'resolved' })
      expect(inMessageBox()).toEqual([])
      expect(waiting()).toBe(1)
    })

    it.each([
      ['ran out', { state: 'expired', reason: 'unblocked' } as End],
      ['was not waiting any more', failed],
      ['was replaced', { state: 'superseded' } as End],
      ['ended without a word on the answer', { state: 'done' } as End],
    ])('the relay took it, but the question %s: the file moves to the message box', async (_n, how) => {
      const client = await sendWith(['wall.png'])
      await end(client, { state: 'resolved' })
      await end(client, how)
      expect(inMessageBox()).toEqual(['wall.png'])
      expect(notice()).toContain('It is in the message box.')
    })

    it.each([
      ['the relay said yes', undefined],
      ['the relay\u2019s yes was lost', lost()],
    ])('%s and the Mac took the file: it is in no box, and nothing says it was not sent', async (_n, reply) => {
      const client = await sendWith(['wall.png'], reply)
      await end(client, done('Answer sent with 1 file'))
      expect(waiting()).toBe(0)
      expect(notice()).toBeUndefined()
    })

    it('the card can end before the send comes back: the end decides, either way', async () => {
      for (const [how, box] of [
        [done('Answer sent with 1 file'), []],
        [failed, ['wall.png']],
      ] as const) {
        const client = show()
        let back: (e: Error) => void = () => {}
        vi.spyOn(client, 'resolveCard').mockReturnValue(new Promise((_, no) => (back = no)))
        add(photo())
        await ready()
        await act(async () => void fireEvent.click(armed(send())))
        await end(client, how)
        await act(async () => back(lost()))
        expect(inMessageBox()).toEqual(box)
        expect(waiting()).toBe(box.length)
        cleanup()
        resetComposer()
      }
    })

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

    it('a refused send leaves the file on the card, to send again', async () => {
      await sendWith(['wall.png'], new TalosClientError('internal', "You're offline."))
      expect(screen.getByText('wall.png')).toBeTruthy()
      expect(send().disabled).toBe(false)
      expect(inMessageBox()).toEqual([])
    })

    it('the owner left the thread meanwhile: the end is settled when the card is on screen again', async () => {
      for (const [how, box] of [
        [done('Answer sent with 1 file'), []],
        [failed, ['wall.png']],
      ] as const) {
        const client = await sendWith(['wall.png'])
        cleanup()
        await end(client, how)
        renderWith(<LiveCard id={question().id} />, client)
        await waitFor(() => expect(waiting()).toBe(box.length))
        expect(inMessageBox()).toEqual(box)
        cleanup()
        resetComposer()
      }
    })

    it('an end this phone only guessed from its clock does not count: the Mac\u2019s own word may still come', async () => {
      const client = await sendWith(['wall.png'])
      await act(async () => client.store.setState((s) => ({ ...s, cards: s.cards.map(guessExpired) })))
      expect(inMessageBox()).toEqual([])
      await end(client, done('Answer sent with 1 file'))
      expect(waiting()).toBe(0)
    })
  })

  describe('where it is not offered', () => {
    const button = () => screen.queryByRole('button', { name: 'Add a photo or file' })
    it('a server that cannot take it', () => {
      show(question(), false)
      expect(button()).toBeNull()
    })
    it.each([
      ['a question of a Mac that cannot take it', 'ask01JBF3V7Q8K2M4N6P8R0S2T4V6'],
      ['a question read off the screen, whose answer is typed there', 'Qq5Qm8ZtRx3Cw9PkNa2HdB'],
    ])('%s', (_n, id) => {
      show(question({ id }))
      expect(button()).toBeNull()
    })
  })
})
