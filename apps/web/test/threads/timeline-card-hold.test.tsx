// #2336: the thread does not move an answer button the owner has in view, or anything under a finger. jsdom has no layout,
// so the scroll box, the content height and each card's height in the content are modelled by hand: these tests prove what
// the thread sets scrollTop to and which taps are sent, not what a real engine paints.
import type { CardT, MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const VIEW = 400
const msg = (seq: number): MessageT => ({
  id: `m_${String(seq).padStart(4, '0')}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
})

let t = 0
let height = 0
let scrollTop = 0
let view = VIEW
const cardY = new Map<string, number>()
/** Every live observer's callback: the thread's and the card body's both watch. */
const observers = new Set<() => void>()
const grew = () => {
  for (const run of [...observers]) run()
}
const rect = (top: number, h: number) =>
  ({ top, bottom: top + h, left: 0, right: 300, width: 300, height: h }) as DOMRect
const original = Element.prototype.getBoundingClientRect

beforeEach(() => {
  t = 1000
  height = 1000
  scrollTop = 0
  view = VIEW
  cardY.clear()
  observers.clear()
  vi.spyOn(armClock, 'now').mockImplementation(() => t)
  vi.spyOn(armClock, 'lag').mockReturnValue(0)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private run: () => void) {}
      observe() {
        observers.add(this.run)
      }
      unobserve() {}
      disconnect() {
        observers.delete(this.run)
      }
    },
  )
  Element.prototype.getBoundingClientRect = function () {
    if ((this as HTMLElement).dataset.testid === 'timeline') return rect(0, view)
    const id = this.closest('[data-card-id]')?.getAttribute('data-card-id')
    const y = id ? cardY.get(id) : undefined
    return y === undefined ? rect(0, 0) : rect(y - scrollTop, 44)
  }
})
afterEach(() => {
  Element.prototype.getBoundingClientRect = original
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function open(cards: CardT[], hasMore = false) {
  const client = setup({ cards }) as FakeClient
  if (hasMore) client.loadHistory = async () => ({ hasMore })
  client.store.setState((s) => ({ ...s, messages: { general: [msg(1), msg(2)] } }))
  vi.spyOn(client, 'resolveCard')
  const scrollRef = createRef<HTMLDivElement>()
  // the box is modelled before the thread's first effect reads it
  const proto = HTMLElement.prototype
  const isBox = (el: HTMLElement) => el.dataset.testid === 'timeline'
  vi.spyOn(proto, 'scrollHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? height : 0) as never
  })
  vi.spyOn(proto, 'clientHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? view : 0) as never
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isBox(this) ? scrollTop : 0
    },
    set(this: HTMLElement, v: number) {
      if (isBox(this)) scrollTop = Math.max(0, Math.min(v, height - view))
    },
  })
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline threadId="general" scrollRef={scrollRef} onOpenItem={vi.fn()} />
      </MemoryRouter>
    </ClientProvider>,
  )
  act(() => grew()) // at the end, and every button's place taken note of
  const sent = () => vi.mocked(client.resolveCard).mock.calls.map(([id]) => id)
  return { client, sent, box: scrollRef.current as HTMLDivElement }
}
afterEach(() => {
  delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop
})

const button = (name: string) => screen.getByRole('button', { name })
const tap = (name: string) => {
  fireEvent.pointerDown(button(name))
  fireEvent.click(button(name), { detail: 1 })
}
const jump = () => screen.queryByTestId('jump-to-latest')
const addMessage = (client: FakeClient, seq: number) =>
  act(() => client.store.setState((s) => ({ ...s, messages: { general: [...(s.messages.general ?? []), msg(seq)] } })))
const cardA = () => makeCard({ title: 'First', primary_label: 'Send A' })
/** A card drawn 300 px down the screen, at the end of a 1000 px thread, long enough to be armed. The owner has touched the thread. */
async function withCard() {
  const a = cardA()
  cardY.set(a.id, 900)
  const view = open([a])
  await screen.findByRole('button', { name: 'Send A' }) // the card view loads on its own
  act(() => grew())
  t += 5000
  expect(scrollTop).toBe(600)
  fireEvent.pointerDown(view.box, { pointerType: 'mouse', button: 0 })
  fireEvent.pointerUp(view.box, { pointerType: 'mouse', button: 0 })
  return { a, ...view }
}

describe('a waiting card in view', () => {
  it('stays put when a new card arrives below it, offers Jump, and still takes the tap', async () => {
    const { a, client, sent } = await withCard()
    const b = makeCard({ title: 'Second', primary_label: 'Send B', created_at: '2026-10-28T15:30:00.000Z' })
    cardY.set(b.id, 1100)
    height = 1200
    act(() => client.store.setState((s) => ({ ...s, cards: [a, b] })))
    act(() => grew())
    expect(scrollTop).toBe(600)
    expect(jump()).not.toBeNull()
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('leaves the end in view when the text size changes', async () => {
    const { a } = await withCard()
    document.documentElement.style.setProperty('font-size', '125%')
    onTestFinished(() => void document.documentElement.style.removeProperty('font-size'))
    height = 1250
    cardY.set(a.id, 1125)
    act(() => grew())
    expect(scrollTop).toBe(850)
    expect(jump()).toBeNull()
  })

  it('scrolls along with a reply streaming in above it, and stays armed for 3 s of it', async () => {
    const { a, client, sent } = await withCard()
    for (let i = 1; i <= 6; i++) {
      t += 500
      height += 100
      cardY.set(a.id, 900 + 100 * i)
      act(() => grew())
      expect(scrollTop).toBe(600 + 100 * i)
    }
    addMessage(client, 3)
    tap('Send A')
    expect(sent()).toEqual([a.id])
    expect(jump()).toBeNull()
  })

  it('waits again when a collapse moved it where the thread could not hold it, and replays no tap', async () => {
    const { a, client, sent } = await withCard()
    // 200 px above it went away: the browser clamps the scroll, and the card drops down the screen
    height = 800
    scrollTop = 400
    cardY.set(a.id, 850)
    addMessage(client, 3)
    tap('Send A')
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    expect(sent()).toEqual([])
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })
})

// The owner's report: every thread with buttons on screen opened a few messages up. While an open is landing the end wins, and
// the button's own wait is what keeps a tap from approving a card that moved.
describe('a thread that has just been opened on a waiting card', () => {
  /** The card is drawn and armed, and the open is still landing. */
  async function justOpened() {
    const a = cardA()
    cardY.set(a.id, 900)
    const view = open([a])
    await screen.findByRole('button', { name: 'Send A' })
    act(() => grew())
    t += ARM_MS
    expect(scrollTop).toBe(600)
    return { a, ...view }
  }

  it.each([0, ARM_MS / 2, ARM_MS - 1])(
    'stays at the end through late rows, and a tap %i ms after one moved the card approves nothing',
    async (ms) => {
      const { a, client, sent } = await justOpened()
      for (let i = 1; i <= 4; i++) {
        t += ARM_MS // still for the whole wait, so the button would take a press until the row moves it
        height += 60 // below the card: it slides up, still in view
        addMessage(client, 2 + i)
        act(() => grew())
        expect(scrollTop).toBe(height - VIEW)
      }
      expect(jump()).toBeNull()
      t += ms
      tap('Send A')
      expect(sent()).toEqual([])
      t += ARM_MS
      tap('Send A')
      expect(sent()).toEqual([a.id])
    },
  )

  it('takes no tap after creeping up the screen in steps too small to notice one by one', async () => {
    const { a, sent } = await justOpened()
    for (let i = 0; i < 10; i++) {
      t += 16
      height += 6
      act(() => grew())
    }
    expect(scrollTop).toBe(660)
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('holds a button the keyboard is on', async () => {
    await justOpened()
    button('Send A').focus()
    height += 600
    act(() => grew())
    expect(scrollTop).toBe(600)
  })

  it('ends when the owner presses in the thread: from then on the card is held', async () => {
    const { client, box } = await justOpened()
    fireEvent.pointerDown(box, { pointerType: 'mouse', button: 0 })
    fireEvent.pointerUp(box, { pointerType: 'mouse', button: 0 })
    height = 1100
    addMessage(client, 3)
    act(() => grew())
    expect(scrollTop).toBe(600)
    expect(jump()).not.toBeNull()
  })

  it('leaves an owner who scrolls up a little where they are when a row arrives', async () => {
    const { client, box } = await justOpened()
    fireEvent.wheel(box, { deltaY: -40 })
    scrollTop = 560
    fireEvent.scroll(box)
    height = 1100
    addMessage(client, 3)
    act(() => grew())
    expect(scrollTop).toBe(560)
  })
})

describe('a settled thread at its end, with a button in view', () => {
  it('shows the buttons of a question that arrives, and the earlier button waits again', async () => {
    const { a, client, sent } = await withCard()
    height = 1132
    act(() =>
      client.store.setState((s) => ({
        ...s,
        readySeq: 1,
        connection: 'online',
        messages: { general: [...(s.messages.general ?? []), { ...msg(3), choices: ['Yes', 'No'] }] },
      })),
    )
    act(() => grew())
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy()
    expect(scrollTop).toBe(732)
    expect(jump()).toBeNull()
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('keeps the end in view when the message box takes room, and the button waits again', async () => {
    const { a, sent } = await withCard()
    view = 352
    act(() => grew())
    expect(scrollTop).toBe(648)
    expect(jump()).toBeNull()
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })
})

// #1769, #2474. An answered card goes to its place in history, above the cards that wait: React takes those out and puts them back
// below it, so the content is short for a moment and the browser clamps the view up by their height. A Mac's web engine has no
// scroll anchoring to undo that, and with the press on "Apply" just made, the move counted as the owner's.
describe('after the owner answers one of several waiting cards', () => {
  const H = 350
  /** Four waiting cards of 350 px, their buttons 300 px down, at the end of the thread; the first starts at `y0`. */
  async function four(at?: number, hasMore = false) {
    const cards = ['A', 'B', 'C', 'D'].map((n, i) =>
      makeCard({ title: n, primary_label: `Send ${n}`, created_at: `2026-10-28T15:0${i}:00.000Z` }),
    )
    const lay = (y0: number, ids: string[]) => {
      ids.forEach((id, i) => void cardY.set(id, y0 + i * H + 300))
      height = y0 + ids.length * H
    }
    lay(
      1000,
      cards.map((c) => c.id),
    )
    const shown = open(cards, hasMore)
    await screen.findByRole('button', { name: 'Send D' })
    act(() => grew())
    t += 11_000
    expect(scrollTop).toBe(2000)
    if (at !== undefined) {
      fireEvent.wheel(shown.box, { deltaY: at - 2000 })
      scrollTop = at
      fireEvent.scroll(shown.box)
    }
    const insert = Node.prototype.insertBefore
    vi.spyOn(Node.prototype, 'insertBefore').mockImplementation(function (this: Node, node, ref) {
      const moved = node.isConnected && node instanceof Element && node.querySelector('[data-card-id]')
      if (moved) scrollTop = Math.min(scrollTop, 700) // the clamp, while the cards are out
      return insert.call(this, node, ref) as never
    })
    // the card's box, for what "in view" means
    const boxes = Element.prototype.getBoundingClientRect
    Element.prototype.getBoundingClientRect = function () {
      const id = /^card-(.*)/.exec(this.id)?.[1]
      const y = id ? cardY.get(id) : undefined
      return y === undefined ? boxes.call(this) : rect(y - 300 - scrollTop, H)
    }
    /** The relay takes the answer, `meanwhile` happens, the Mac confirms it: the card folds to 60 px above the ones left. */
    const answer = async (name: string, meanwhile = () => {}) => {
      const i = 'ABCD'.indexOf(name)
      vi.mocked(shown.client.resolveCard).mockImplementation(async () => {})
      tap(`Send ${name}`)
      await vi.waitFor(() => expect(shown.sent()).toHaveLength(1))
      await act(async () => {})
      meanwhile()
      lay(
        1060,
        cards.filter((_, k) => k !== i).map((c) => c.id),
      )
      cardY.delete(cards[i]!.id)
      act(() =>
        shown.client.store.setState((st) => ({
          ...st,
          cards: st.cards.map((c) =>
            c.title === name
              ? { ...c, state: 'done', resolution: { action: 'primary', at: '2026-10-28T16:00:00.000Z', by: 'x' } }
              : c,
          ) as CardT[],
        })),
      )
      fireEvent.scroll(shown.box)
      act(() => grew())
      fireEvent.scroll(shown.box)
    }
    const top = (name: string) => (cardY.get(cards['ABCD'.indexOf(name)]!.id) as number) - 300 - scrollTop
    return { ...shown, answer, top }
  }

  it.each([
    ['the last of them: the one before it', 'D', 'C'],
    ['one in the middle: the one after it', 'C', 'D'],
    ['one with two below it: the one after it', 'B', 'C'],
  ])('shows the next one whole after %s', async (_what, answered, next) => {
    const { answer, top } = await four({ C: 1700, B: 1350 }[answered]) // scrolled up, to the card and the top of the next
    await answer(answered)
    expect(top(next)).toBeGreaterThanOrEqual(0)
    expect(top(next) + H).toBeLessThanOrEqual(VIEW)
    // the Mac's line about the answer comes a moment later, above the cards that wait
    for (const [id, y] of cardY) cardY.set(id, y + 60)
    height += 60
    act(() => grew())
    expect(top(next)).toBeGreaterThanOrEqual(0)
    expect(top(next) + H).toBeLessThanOrEqual(VIEW)
  })

  it('a card brought into view takes no tap until it has been still', async () => {
    const { answer, sent } = await four()
    await answer('D')
    tap('Send C')
    expect(sent()).toHaveLength(1)
    t += ARM_MS
    tap('Send C')
    expect(sent()).toHaveLength(2)
  })
})

it('after the only card is answered the reply stays in view, also when the owner had scrolled up to read the card', async () => {
  const { a, box, client, sent } = await withCard()
  fireEvent.wheel(box, { deltaY: -100 })
  scrollTop = 500
  fireEvent.scroll(box)
  vi.mocked(client.resolveCard).mockImplementation(async () => {})
  tap('Send A')
  await vi.waitFor(() => expect(sent()).toEqual([a.id]))
  await act(async () => {})
  cardY.delete(a.id)
  height = 1200
  scrollTop = 400 // the browser's move, right after the press
  fireEvent.scroll(box)
  const resolution = { action: 'primary', at: '2026-10-28T16:00:00.000Z', by: 'x' }
  act(() => client.store.setState((s) => ({ ...s, cards: [{ ...a, state: 'done', resolution } as CardT] })))
  height = 1500
  addMessage(client, 3)
  act(() => grew())
  expect(scrollTop).toBe(1100)
  expect(jump()).toBeNull()
})

describe('a finger on the thread', () => {
  it('holds the view still until it lifts', async () => {
    const { client, box } = open([])
    expect(scrollTop).toBe(600)
    fireEvent.touchStart(box, { touches: [{}] })
    height = 1300
    addMessage(client, 3)
    act(() => grew())
    expect(scrollTop).toBe(600)
    fireEvent.touchEnd(box, { touches: [] })
    await vi.waitFor(() => expect(scrollTop).toBe(900))
  })
})

describe('a held card while the page changes by itself', () => {
  afterEach(() => {
    delete (document as Partial<Document>).elementFromPoint
  })
  it('a cover that closes in the same frame as a streamed line above the held card still starts the wait', async () => {
    const { a, sent } = await withCard()
    const el = button('Send A')
    const cover = document.createElement('div')
    let over = true
    document.elementFromPoint = () => (over ? cover : el)
    act(() => void window.dispatchEvent(new Event('resize')))
    t += 5000
    over = false
    height += 100
    cardY.set(a.id, 1000)
    act(() => grew())
    expect(scrollTop).toBe(700)
    t += 150
    tap('Send A')
    expect(sent()).toEqual([])
  })
})
