// Opening a thread always lands on the newest row: first open, switching to another thread, and coming back to one. A
// "New messages" line may be drawn but is never where the view goes. An explicit jump (a card link) still goes to its card.
//
// jsdom has no layout. Heights and the browser's scrollTop clamp are modelled by hand below, so these tests prove the
// decisions the component makes (what it sets scrollTop to, and when), not what a real engine paints. A real-browser pass
// (a Mac) is still needed for scroll anchoring and image decode timing.
import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { type RefObject, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const VIEW = 400
const msg = (seq: number, thread: string): MessageT => ({
  id: `m_${thread}_${String(seq).padStart(4, '0')}`,
  thread_id: thread,
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
})
const range = (to: number, thread: string) => Array.from({ length: to }, (_, i) => msg(i + 1, thread))

const scrolled = vi.fn()
beforeEach(() => {
  Element.prototype.scrollIntoView = scrolled // jsdom has none
  scrolled.mockClear()
})
afterEach(() => {
  vi.unstubAllGlobals()
})

function Harness({
  scrollRef,
  bind,
  highlightCard,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  bind: (set: (t: string) => void) => void
  highlightCard?: string | undefined
}) {
  const [thread, set] = useState('a')
  const [visit, setVisit] = useState(0)
  bind((t) => {
    set(t)
    setVisit((n) => n + 1) // as the router: going to the thread on screen is a visit too
  })
  return (
    <Timeline
      threadId={thread}
      scrollRef={scrollRef}
      onOpenItem={vi.fn()}
      footer={<img alt="Attachment still loading" />}
      highlightCard={highlightCard}
      visit={visit}
    />
  )
}

/** A scroller with a settable content height, the browser's clamp of scrollTop, and a hand-fired ResizeObserver. */
function scene(extra: { cards?: ReturnType<typeof makeCard>[]; unread?: Record<string, number> } = {}) {
  const resizers = new Set<() => void>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private cb: () => void) {}
      observe() {
        resizers.add(this.cb)
      }
      disconnect() {
        resizers.delete(this.cb)
      }
    },
  )
  const heights: Record<string, number> = { a: 3000, b: 5000 }
  let shown = 'a'
  let top = 0
  let box: HTMLDivElement | null = null
  const scrollRef = {
    get current() {
      return box
    },
    set current(node: HTMLDivElement | null) {
      box = node
      if (!node) return
      Object.defineProperties(node, {
        clientHeight: { value: VIEW },
        scrollHeight: { get: () => heights[shown] ?? 0 },
        scrollTop: {
          // the engine clamps an offset that is past the end of shorter content
          get: () => Math.min(top, Math.max(0, (heights[shown] ?? 0) - VIEW)),
          set: (v: number) => {
            top = Math.max(0, Math.min(v, (heights[shown] ?? 0) - VIEW))
          },
        },
      })
    },
  }
  const client: FakeClient = setup(extra.cards ? { cards: extra.cards } : {})
  client.loadHistory = vi.fn(async () => ({ hasMore: false }))
  client.store.setState((s) => ({
    ...s,
    messages: { ...s.messages, a: range(60, 'a'), b: range(60, 'b') },
    unread: { a: extra.unread?.a ?? 0, b: extra.unread?.b ?? 0 },
    readUpto: { a: 60 - (extra.unread?.a ?? 0), b: 60 - (extra.unread?.b ?? 0) },
    readySeq: 1,
    connection: 'online',
  }))
  let setThread: (t: string) => void = () => {}
  const ui = (highlightCard?: string) => (
    <ClientProvider client={client}>
      <MemoryRouter>
        <Harness scrollRef={scrollRef} bind={(set) => (setThread = set)} highlightCard={highlightCard} />
      </MemoryRouter>
    </ClientProvider>
  )
  return {
    client,
    heights,
    ui,
    timeline: () => screen.getByTestId('timeline'),
    /** The reader drags the scroller up (a scroll event the browser would send). */
    scrollUp: (to: number) => {
      const el = screen.getByTestId('timeline')
      el.scrollTop = to
      fireEvent.scroll(el)
    },
    /** Navigate to another thread; the new thread's content height is in place before React commits it. */
    go: async (thread: string) => {
      shown = thread
      await act(async () => setThread(thread))
      await act(async () => {
        await new Promise(requestAnimationFrame)
      })
    },
    /** The content grows after open (a late image, a card measuring, a history page) and the observers fire. */
    grow: async (by: number) => {
      heights[shown] = (heights[shown] ?? 0) + by
      await act(async () => {
        for (const r of [...resizers]) r()
        await new Promise(requestAnimationFrame)
      })
    },
    show: (thread: string) => {
      shown = thread
    },
  }
}

const bottom = (el: HTMLElement) => el.scrollHeight - VIEW

it('opens a thread with unread messages at the bottom, with the New messages line still drawn', async () => {
  const s = scene({ unread: { a: 3 } })
  render(s.ui())
  expect(await screen.findByTestId('unread-marker')).toBeTruthy()
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
  expect(scrolled).not.toHaveBeenCalled() // the line is never a scroll target
})

it('switching from a thread scrolled up lands the next thread at its bottom', async () => {
  const s = scene({ unread: { b: 4 } })
  render(s.ui())
  s.scrollUp(1000)
  expect(s.timeline().scrollTop).toBe(1000)
  await s.go('b')
  expect(await screen.findByTestId('unread-marker')).toBeTruthy()
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
  expect(scrolled).not.toHaveBeenCalled()
})

it('returning to the thread that was left scrolled up lands at its bottom, not its old offset', async () => {
  const s = scene()
  render(s.ui())
  s.scrollUp(1000)
  await s.go('b')
  s.scrollUp(2000)
  await s.go('a')
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
  await s.go('b')
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
})

it('going to the thread already on screen (its row, a notification) lands at its bottom', async () => {
  const s = scene()
  render(s.ui())
  s.scrollUp(1000)
  await s.go('a')
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
})

it('late layout after a switch (an image, a card measuring) still ends at the bottom', async () => {
  const s = scene()
  render(s.ui())
  s.scrollUp(1000)
  await s.go('b')
  await s.grow(350)
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
  await s.grow(900)
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
})

it('an older page that lands after a switch does not leave the view short of the bottom', async () => {
  const s = scene()
  // thread b is short, so it loads its history by itself; the page is prepended and the content gets taller above
  s.client.store.setState((st) => ({ ...st, messages: { ...st.messages, b: range(5, 'b').slice(2) } }))
  s.client.loadHistory = vi.fn(async () => {
    s.heights.b = (s.heights.b ?? 0) + 1200
    s.client.store.setState((st) => ({ ...st, messages: { ...st.messages, b: range(5, 'b') } }))
    return { hasMore: false }
  }) as never
  render(s.ui())
  s.scrollUp(1000)
  await s.go('b')
  await s.grow(0)
  expect(s.client.loadHistory).toHaveBeenCalled()
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
})

it('guard: scrolling up after open still works, and rows that arrive meanwhile count on the pill', async () => {
  const s = scene()
  render(s.ui())
  await s.go('b')
  expect(s.timeline().scrollTop).toBe(bottom(s.timeline()))
  s.scrollUp(2000)
  await s.grow(300)
  expect(s.timeline().scrollTop).toBe(2000) // still where the reader put it
  expect(screen.getByTestId('jump-to-latest')).toBeTruthy()
  act(() =>
    s.client.store.setState((st) => ({
      ...st,
      messages: { ...st.messages, b: [...range(60, 'b'), msg(61, 'b')] },
    })),
  )
  expect(s.timeline().scrollTop).toBe(2000)
  expect((await screen.findByTestId('jump-count')).textContent).toBe('1')
})

it('guard: an explicit jump to a card still goes to the card, not the bottom', async () => {
  const card = makeCard({ thread_id: 'a' })
  const s = scene({ cards: [card] })
  render(s.ui(card.id))
  const target = document.getElementById(`card-${card.id}`)
  expect(target).not.toBeNull()
  expect(scrolled.mock.contexts).toContain(target)
  expect(scrolled).toHaveBeenCalledWith({ block: 'center' })
})
