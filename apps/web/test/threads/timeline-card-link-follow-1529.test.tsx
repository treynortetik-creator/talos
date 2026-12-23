// #1529: a thread opened from a card link (/card/:id) scrolled back to that card on every new row, so the owner's own send and
// the reply to it stayed below the fold. The link holds the view only until the owner does something.
//
// jsdom has no layout: the heights, the scrollTop clamp and scrollIntoView are modelled by hand, so these tests prove what
// the thread sets scrollTop to and when, not what a real engine paints.
import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const VIEW = 400
const ROW = 100
const msg = (n: number, over: Partial<MessageT> = {}): MessageT => ({
  id: `m_${String(n).padStart(4, '0')}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `message ${n}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq: n,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + n * 60_000).toISOString(),
  ...over,
})
const unsent = (n: number): MessageT => {
  const { seq: _seq, ...rest } = msg(n, { author: 'owner' })
  return rest
}

let height = 0
let top = 0
let cardTop = 0
let resized = () => {}
const isBox = (el: Element) => (el as HTMLElement).dataset?.testid === 'timeline'
const clamp = (v: number) => Math.max(0, Math.min(v, height - VIEW))

beforeEach(() => {
  height = 60 * ROW
  top = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(run: () => void) {
        resized = run
      }
      observe() {}
      disconnect() {}
    },
  )
  const proto = HTMLElement.prototype
  vi.spyOn(proto, 'scrollHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? height : 0) as never
  })
  vi.spyOn(proto, 'clientHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? VIEW : 0) as never
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isBox(this) ? top : 0
    },
    set(this: HTMLElement, v: number) {
      if (isBox(this)) top = clamp(v)
    },
  })
  // the only thing scrolled into view here is the linked card, to the middle of the view
  Element.prototype.scrollIntoView = vi.fn(() => {
    top = clamp(cardTop - VIEW / 2)
  })
})
afterEach(() => {
  delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** A thread of 60 rows opened from the link of an answered card whose middle is `y` px down the content. */
function openLink(y: number, late = 0) {
  cardTop = y
  const card = makeCard({ thread_id: 'general', state: 'done', created_at: msg(30).created_at })
  const client = setup({ cards: [card] })
  client.loadHistory = vi.fn(async () => ({ hasMore: false }))
  let rows = Array.from({ length: 60 }, (_, i) => msg(i + 1))
  const store = () => client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: rows } }))
  store()
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline
          threadId="general"
          scrollRef={{ current: null }}
          onOpenItem={vi.fn()}
          footer={<img alt="" />}
          highlightCard={card.id}
        />
      </MemoryRouter>
    </ClientProvider>,
  )
  const box = screen.getByTestId('timeline')
  height += late // the content grew between the jump and the browser's scroll event for it
  fireEvent.scroll(box)
  /** What the browser does after a change: the resize observer, then the scroll event. */
  const settle = () => {
    act(() => resized())
    fireEvent.scroll(box)
  }
  settle()
  return {
    box,
    add: (m: MessageT) => {
      rows = [...rows, m]
      height += ROW
      act(store)
      settle()
    },
    stored: (id: string, seq: number) => {
      rows = rows.map((m) => (m.id === id ? { ...m, seq } : m))
      act(store)
      settle()
    },
  }
}
const end = () => height - VIEW
const pill = () => screen.queryByTestId('jump-to-latest')

it.each([
  ['far above the end', 3000],
  ['just above the end', 5700],
  ['at the end, where the first send still showed', 5950],
])('after a card link %s, each send goes to the end and its reply is followed', (_where, y) => {
  const s = openLink(y)
  expect(top).toBe(clamp(y - VIEW / 2))
  for (const n of [61, 63, 65]) {
    s.add(unsent(n))
    expect(top).toBe(end())
    s.stored(msg(n).id, n)
    s.add(msg(n + 1))
    expect(top).toBe(end())
    expect(pill()).toBeNull()
  }
})

it('the owner who scrolled on from the linked card is not taken back to it by a new row', () => {
  const s = openLink(3000)
  fireEvent.wheel(s.box)
  s.box.scrollTop = 1000
  fireEvent.scroll(s.box)
  s.add(msg(61))
  expect(top).toBe(1000)
  expect(screen.getByTestId('jump-count').textContent).toBe('1')
})

it('back at the end by hand, a new row is followed', () => {
  const s = openLink(3000)
  fireEvent.wheel(s.box)
  s.box.scrollTop = height
  fireEvent.scroll(s.box)
  s.add(msg(61))
  expect(top).toBe(end())
})

it('guard: rows that catch up before the owner does anything leave the linked card in view', () => {
  const s = openLink(5700)
  s.add(msg(61))
  s.add(msg(62))
  expect(top).toBe(clamp(5700 - VIEW / 2))
})

it('the linked card stays in view as what is above it takes its height, until the owner does something', () => {
  const s = openLink(3000)
  const above = (px: number) => {
    height += px
    cardTop += px
    act(() => resized())
  }
  above(300)
  expect(top).toBe(3100)
  fireEvent.wheel(s.box)
  above(300)
  expect(top).toBe(3100)
})

it.each([
  ['a picture below is still loading', 0],
  ['the content grows as the thread jumps', 28],
])('the view stays at the linked card when %s', (_what, late) => {
  if (!late) {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(false)
    vi.spyOn(HTMLImageElement.prototype, 'getBoundingClientRect').mockReturnValue({
      top: 2000,
      bottom: 2300,
    } as DOMRect)
  }
  openLink(3000, late)
  expect(top).toBe(2800)
})
