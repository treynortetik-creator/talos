// Cards that wait at the end fold into one line when the owner sends something, and only the owner opens them again (cardsFold.tsx).
// jsdom has no layout: what is drawn is read from the row's class, and where things land is proved in a real engine.
import type { CardT, MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { resetEditDraftsForTests, saveEditDraft } from '../../src/features/cards/editDrafts.ts'
import type { FindRequest } from '../../src/features/find/ThreadFind.tsx'
import { AT_IT_MS, freePlace } from '../../src/features/threads/cardsFold.tsx'
import { scrollToCard } from '../../src/features/threads/NeedsYouChip.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { useOpenCount } from '../../src/lib/threadOpens.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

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
    find: (on: boolean) => rerender(thread(1, on ? { ask: 1, host: null, phone: false, onClose: vi.fn() } : undefined)),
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
