// A reader in the middle of a reply that is being written keeps their line when the finished message takes its place (readerLine.ts).
// jsdom has no layout: a paragraph is 40 px, any other row 100 px, and a message has a 30 px quote on top, as real answers have. The
// box cuts the scroll position off when it gets shorter, as a browser does.
import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, render } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noteLanded, useLiveReply } from '../../src/features/threads/liveReply.ts'
import { dropLine } from '../../src/features/threads/readerLine.ts'
import { ThreadFooter } from '../../src/features/threads/ThreadFooter.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const VIEW = 400
const text = Array.from({ length: 60 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n')
const msg = (id: string, seq: number, over: Partial<MessageT> = {}): MessageT => ({
  id: `m_${id}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: id,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, seq)).toISOString(),
  ...over,
})

let scrollTop = 0
/** What a code strip adds under each paragraph of the message, a moment after it is drawn. */
let strip = 0
/** How tall a waiting card is. Cards that wait stand after the last message, and above a reply being written. */
let cardHeight = 300
const observers = new Set<() => void>()
const grew = () => act(() => [...observers].forEach((run) => void run()))
const isBox = (el: Element) => (el as HTMLElement).dataset.testid === 'timeline'
type Piece = { el: Element; top: number; height: number }
type Page = { pieces: Piece[]; height: number }
function measure(): Page {
  const pieces: Piece[] = []
  let y = 0
  for (const row of document.querySelectorAll(
    '[data-testid=timeline] :is([data-msg-id], [id^=card-], [data-testid=live-reply])',
  )) {
    const top = y
    const paragraphs = row.querySelectorAll('.prose-talos p')
    const live = (row as HTMLElement).dataset.testid === 'live-reply'
    if (paragraphs.length > 0 && !live) y += 30
    for (const p of paragraphs) {
      pieces.push({ el: p, top: y, height: 40 })
      y += 40 + (live ? 0 : strip)
    }
    if (paragraphs.length === 0) y += row.id.startsWith('card-') ? cardHeight : 100
    pieces.push({ el: row, top, height: y - top })
  }
  return { pieces, height: y }
}
/** The page as last measured, by the two heights above, until something in the document changes. */
const known = new Map<string, Page>()
const changes = new MutationObserver(() => known.clear())
changes.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
function layout(): Page {
  if (changes.takeRecords().length > 0) known.clear()
  const heights = `${strip} ${cardHeight}`
  if (!known.has(heights)) known.set(heights, measure())
  return known.get(heights) as Page
}
const cut = (v: number) => Math.max(0, Math.min(v, layout().height - VIEW))
const originalRect = Element.prototype.getBoundingClientRect

beforeEach(() => {
  scrollTop = 0
  strip = 0
  cardHeight = 300
  observers.clear()
  dropLine()
  useLiveReply.getState().clear()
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
  const proto = HTMLElement.prototype
  vi.spyOn(proto, 'scrollHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? layout().height : 0) as never
  })
  vi.spyOn(proto, 'clientHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? VIEW : 0) as never
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isBox(this) ? scrollTop : 0
    },
    set(this: HTMLElement, v: number) {
      if (isBox(this)) scrollTop = cut(v)
    },
  })
  Element.prototype.getBoundingClientRect = function () {
    const at = (top: number, height: number) => ({ top, bottom: top + height, height, width: 300, left: 0 }) as DOMRect
    if (isBox(this)) return at(0, VIEW)
    const piece = layout().pieces.find((p) => p.el === this)
    return piece ? at(piece.top - scrollTop, piece.height) : at(0, 0)
  }
})
afterEach(() => {
  Element.prototype.getBoundingClientRect = originalRect
  delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

let serial = 0
function open(ownersToo = false, cards = 0) {
  serial++ // every message has an id of its own, also from test to test
  const client = setup({
    cards: Array.from({ length: cards }, (_, i) => ({
      ...makeCard({ title: `Card ${i + 1}` }),
      created_at: new Date(Date.UTC(2026, 9, 1, 13, i)).toISOString(),
    })),
  })
  client.store.setState((s) => ({
    ...s,
    messages: {
      general: Array.from({ length: 10 }, (_, i) =>
        msg(`old${i}`, i + 1, ownersToo && i % 4 === 1 ? { author: 'owner' } : {}),
      ),
    },
  }))
  const ref = createRef<HTMLDivElement>()
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline
          threadId="general"
          scrollRef={ref}
          onOpenItem={vi.fn()}
          footer={<ThreadFooter threadId="general" />}
        />
      </MemoryRouter>
    </ClientProvider>,
  )
  act(() => useLiveReply.getState().set('general', 'k', text, Date.now()))
  grew()
  const box = ref.current as HTMLDivElement
  expect(scrollTop).toBe(cut(1e9)) // followed to the end
  return {
    up(by: number) {
      fireEvent.wheel(box, { deltaY: -by })
      scrollTop = cut(scrollTop - by)
      fireEvent.scroll(box)
    },
    /** The live row goes; the browser cuts the position off, and its event may come before the message does. */
    gone(event: boolean) {
      act(() => {
        noteLanded('general')
        useLiveReply.getState().clear()
      })
      scrollTop = cut(scrollTop)
      if (event) {
        fireEvent.scroll(box)
        grew()
      }
    },
    card() {
      const c = { ...makeCard({ title: 'Late card' }), created_at: new Date(Date.UTC(2026, 9, 1, 14)).toISOString() }
      act(() => client.store.setState((s) => ({ ...s, cards: [...s.cards, c] })))
      grew()
    },
    write(next: string) {
      act(() => useLiveReply.getState().set('general', next.slice(0, 20) + next.length, next, Date.now()))
      grew()
    },
    /** An earlier message comes in above everything. */
    older() {
      const first = msg(`older${serial}`, 0)
      act(() => client.store.setState((s) => ({ ...s, messages: { general: [first, ...(s.messages.general ?? [])] } })))
      grew()
    },
    message(id = 'answer', seq = 20, said = text) {
      const full = msg(`${id}${serial}`, seq, { text: said, format: 'markdown' })
      act(() => client.store.setState((s) => ({ ...s, messages: { general: [...(s.messages.general ?? []), full] } })))
      grew()
      fireEvent.scroll(box)
    },
  }
}
/** Where paragraph `n` is in the view. */
const lineAt = (n: number) => {
  const own = layout().pieces.filter((p) => p.el.textContent === `Paragraph ${n}.` && p.el.tagName === 'P')
  return (own[0] as Piece).top - scrollTop
}

describe.each([200, 900, 2000])('a reader %i px above the end of a reply being written', (up) => {
  it.each(['together', 'with a gap', 'the message first'])('keeps their line: %s', (order) => {
    const t = open()
    t.up(up)
    const n = Math.floor((scrollTop - 1000) / 40) + 1 // the paragraph at the top of the view
    const was = lineAt(n)
    expect(was).toBeGreaterThan(-40)
    expect(was).toBeLessThanOrEqual(0)
    if (order === 'the message first') {
      t.message()
      expect(lineAt(n)).toBe(was)
      t.gone(true)
    } else {
      t.gone(order === 'with a gap')
      t.message()
    }
    expect(lineAt(n)).toBe(was)
    strip = 4 // the strips come a moment later, also above the line
    grew()
    expect(lineAt(n)).toBe(was)
    t.up(100) // the owner's scroll ends it
    const now = scrollTop
    strip = 8
    grew()
    expect(scrollTop).toBe(now)
  })
})

it('whoever is at the end stays at the end', () => {
  const t = open()
  t.gone(false)
  t.message()
  expect(scrollTop).toBe(cut(1e9))
})

it('a reader above the reply keeps their place', () => {
  const t = open()
  t.up(2400) // 400 px above its start
  const was = scrollTop
  t.gone(true)
  t.message()
  expect(scrollTop).toBe(was)
})

describe('a card waits, the text being written stands under it, and the finished answer goes above it', () => {
  const finish = (t: ReturnType<typeof open>, order: string) => {
    if (order === 'the message first') t.message()
    t.gone(order === 'with a gap')
    if (order !== 'the message first') t.message()
  }
  const openAt = (cards: number, height: number, top: number) => {
    cardHeight = height
    const t = open(false, cards)
    t.up(scrollTop - top)
    expect(scrollTop).toBe(top)
    return t
  }
  describe.each(['together', 'with a gap', 'the message first'])('%s', (order) => {
    it('a reader in the middle of the answer keeps their line', () => {
      const t = openAt(1, 300, 1300 + 40 * 20)
      const was = lineAt(21)
      expect(was).toBe(0)
      finish(t, order)
      expect(lineAt(21)).toBe(was)
    })
  })
})
