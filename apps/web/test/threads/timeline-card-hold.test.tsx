// #2336: the thread does not move an answer button the owner has in view, or anything under a finger. jsdom has no layout,
// so the scroll box, the content height and each card's height in the content are modelled by hand: these tests prove what
// the thread sets scrollTop to and which taps are sent, not what a real engine paints.
import type { CardT, MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

function open(cards: CardT[]) {
  const client = setup({ cards }) as FakeClient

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

const addMessage = (client: FakeClient, seq: number) =>
  act(() => client.store.setState((s) => ({ ...s, messages: { general: [...(s.messages.general ?? []), msg(seq)] } })))
const cardA = () => makeCard({ title: 'First', primary_label: 'Send A' })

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

    return { a, ...view }
  }

  it('a tap just before the wait ends after a card moves approves nothing', async () => {
    const { a, client, sent } = await justOpened()
    for (let i = 1; i <= 4; i++) {
      t += ARM_MS // still for the whole wait, so the button would take a press until the row moves it
      height += 60 // below the card: it slides up, still in view
      addMessage(client, 2 + i)
      act(() => grew())
    }

    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += ARM_MS
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('takes no tap after creeping up the screen in steps too small to notice one by one', async () => {
    const { a, sent } = await justOpened()
    for (let i = 0; i < 10; i++) {
      t += 16
      height += 6
      act(() => grew())
    }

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
  async function four() {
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
    const shown = open(cards)
    await screen.findByRole('button', { name: 'Send D' })
    act(() => grew())
    t += 11_000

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
    const answer = async (name: string) => {
      const i = 'ABCD'.indexOf(name)
      vi.mocked(shown.client.resolveCard).mockImplementation(async () => {})
      tap(`Send ${name}`)
      await vi.waitFor(() => expect(shown.sent()).toHaveLength(1))
      await act(async () => {})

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
    return { ...shown, answer }
  }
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
