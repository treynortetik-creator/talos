import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type RefObject, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { placePage } from '../../src/lib/historyPlace.ts'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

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

// #1529: a thread opened from a card link (/card/:id) scrolled back to that card on every new row, so the owner's own send and
// the reply to it stayed below the fold. The link holds the view only until the owner does something.
//
// jsdom has no layout: the heights, the scrollTop clamp and scrollIntoView are modelled by hand, so these tests prove what
// the thread sets scrollTop to and when, not what a real engine paints.
describe('timeline card link follow 1529', () => {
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
})

// #1768: history rows with no seq sit where their page put them, so ↓ (Jump to latest) and a thread switch end on the
// newest message. jsdom has no layout: scroll heights are set by hand; a real engine's paint is not proven here.
describe('timeline history seqless', () => {
  const msg = (id: string, seq?: number, author: MessageT['author'] = 'agent'): MessageT => ({
    id,
    thread_id: 'a',
    author,
    kind: 'text',
    text: id,
    format: 'plain',
    attachments: [],
    via: 'app',
    ...(seq !== undefined ? { seq } : {}),
    created_at: new Date(Date.UTC(2026, 11, 11) + (seq ?? 0) * 60_000).toISOString(),
  })

  it('↓ and a return to the thread end on the newest message after older history loaded', async () => {
    const client = setup({})
    client.loadHistory = vi.fn(async () => ({ hasMore: false }))
    const newer = Array.from({ length: 60 }, (_, i) => msg(`m_newer_${i}`, 100 + i))
    const older = placePage([
      msg('m_first', undefined, 'owner'),
      msg('m_reply', 50),
      msg('m_owner', undefined, 'owner'),
    ])
    client.store.setState((s) => ({
      ...s,
      // the old page is after the newer rows in the list, as rows fetched later can be
      messages: { ...s.messages, a: [...newer, ...older], b: [] },
      readySeq: 1,
      connection: 'online',
    }))
    const scrollRef = { current: null as HTMLDivElement | null }
    const ui = (thread: string) => (
      <ClientProvider client={client}>
        <MemoryRouter>
          <Timeline threadId={thread} scrollRef={scrollRef} onOpenItem={vi.fn()} />
        </MemoryRouter>
      </ClientProvider>
    )
    const view = render(ui('a'))
    const el = screen.getByTestId('timeline')
    Object.defineProperties(el, { clientHeight: { value: 400 }, scrollHeight: { value: 5000 } })
    const last = () => Array.from(el.querySelectorAll<HTMLElement>('[data-msg-id]')).at(-1)?.dataset.msgId
    el.scrollTop = 0
    fireEvent.scroll(el)
    await act(async () => fireEvent.click(screen.getByTestId('jump-to-latest')))
    expect(el.scrollTop).toBe(5000)
    expect(last()).toBe('m_newer_59')
    await act(async () => view.rerender(ui('b')))
    await act(async () => view.rerender(ui('a')))
    expect(last()).toBe('m_newer_59')
  })
})

// D1 + D30: a thread must not look empty on a new or long-away device, and scrolling back must not lose the place.
describe('timeline new device', () => {
  const msg = (seq: number, author: 'agent' | 'owner' = 'agent'): MessageT => ({
    id: `m_${String(seq).padStart(4, '0')}`,
    thread_id: 'general',
    author,
    kind: 'text',
    text: `message ${seq}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq,
    created_at: new Date(Date.UTC(2026, 9, 1, 12, seq)).toISOString(),
  })

  /** A device that has never loaded the thread: nothing cached, 30 unread, the Mac holds 30 messages. */
  function newDevice(opts: { macOffline?: boolean } = {}) {
    const client: FakeClient = setup(opts.macOffline ? { macOffline: true } : {})
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [] }, unread: { general: 30 } }))
    const history = Array.from({ length: 30 }, (_, i) => msg(i + 1))
    const load = vi.fn(async (_t: string, before?: number) => {
      if (!client.store.getState().presence.bridge_online)
        return { hasMore: false, unavailable: 'mac_offline' as const }
      const page = history.filter((m) => before === undefined || (m.seq as number) < before)
      client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [...page, ...(s.messages.general ?? [])] },
      }))
      return { hasMore: false }
    })
    client.loadHistory = load
    return { client, load }
  }

  const open = (client: FakeClient) => renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')

  describe('a new device opens a thread', () => {
    it('loads history by itself instead of saying "No messages yet" next to 30 unread', async () => {
      const { client, load } = newDevice()
      open(client)
      expect(await screen.findByText('message 30')).toBeTruthy()
      expect(load).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/No messages yet/)).toBeNull()
    })

    it('never claims the thread is empty while the Mac is offline; shows no dead button, and loads when the Mac returns', async () => {
      const { client, load } = newDevice({ macOffline: true })
      open(client)
      expect(await screen.findByText(/live on your Mac/)).toBeTruthy()
      expect(screen.queryByText(/No messages yet/)).toBeNull()
      expect(screen.queryByTestId('load-earlier')).toBeNull()
      expect(screen.queryByTestId('thread-empty-explainer')).toBeNull()
      act(() => client.setMacOnline(true))
      expect(await screen.findByText('message 30')).toBeTruthy()
      expect(load).toHaveBeenCalledTimes(2)
    })

    it('does not mark unread messages read before they are on screen', async () => {
      const { client } = newDevice({ macOffline: true })
      open(client)
      await screen.findByText(/live on your Mac/)
      expect(client.store.getState().unread.general).toBe(30)
    })

    it('puts a "New messages" line above the first unread one', async () => {
      const { client } = newDevice()
      client.store.setState((s) => ({ ...s, unread: { general: 5 } }))
      open(client)
      await screen.findByText('message 30')
      const marker = await screen.findByTestId('unread-marker')
      const next = marker.nextElementSibling as HTMLElement
      expect(next.textContent).toContain('message 26')
      expect(marker.previousElementSibling?.textContent).not.toContain('message 26')
    })
  })

  describe('Load earlier', () => {
    it('stays when a page fails, says so, and works on the next press', async () => {
      const { client, load } = newDevice()
      load.mockRejectedValueOnce(new Error('timeout'))
      open(client)
      const btn = await screen.findByText('Could not load. Try again')
      expect(btn).toBeTruthy()
      await userEvent.click(btn)
      expect(await screen.findByText('message 30')).toBeTruthy()
      expect(load).toHaveBeenCalledTimes(2)
    })
  })
})

// Opening a thread always lands on the newest row: first open, switching to another thread, and coming back to one. A
// "New messages" line may be drawn but is never where the view goes. An explicit jump (a card link) still goes to its card.
//
// jsdom has no layout. Heights and the browser's scrollTop clamp are modelled by hand below, so these tests prove the
// decisions the component makes (what it sets scrollTop to, and when), not what a real engine paints. A real-browser pass
// (a Mac) is still needed for scroll anchoring and image decode timing.
describe('timeline open at bottom', () => {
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

  it('going to the thread already on screen (its row, a notification) lands at its bottom', async () => {
    const s = scene()
    render(s.ui())
    s.scrollUp(1000)
    await s.go('a')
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

  it('asks for older messages once the reader scrolls up, and keeps what they read by then in place', async () => {
    const s = scene()
    const load = Promise.withResolvers<{ hasMore: boolean }>()
    const asked = vi.fn(() => load.promise)
    s.client.loadHistory = asked
    const put = (a: MessageT[]) => {
      s.heights.a = a.length * 30
      s.client.store.setState((st) => ({ ...st, messages: { ...st.messages, a } }))
    }
    put(range(60, 'a').slice(10))
    render(s.ui())
    const el = s.timeline()
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const i = [...el.querySelectorAll('[data-msg-id]')].indexOf(this)
      return i < 0 ? new DOMRect() : new DOMRect(0, i * 30 - el.scrollTop, 300, 30)
    })
    onTestFinished(() => rects.mockRestore())
    fireEvent.scroll(el)
    expect(asked).not.toHaveBeenCalled()
    s.scrollUp(900)
    s.scrollUp(700)
    expect(asked).toHaveBeenCalledTimes(1)
    await act(async () => {
      put(range(61, 'a')) // ten above, and one below that must not count
      load.resolve({ hasMore: true })
    })
    expect(el.scrollTop).toBe(1000)
  })
})

// Review of the new-device Timeline PR: the Inbox keeps its history, the line and the mark-read guard hold up on a cold
// launch, a long thread retries, and a wiped window starts the open over.
describe('timeline review fixes', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn() // jsdom has none
  })

  const msg = (seq: number, thread = 'general', over: Partial<MessageT> = {}): MessageT => ({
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
    ...over,
  })
  const range = (from: number, to: number, thread = 'general') =>
    Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, thread))

  const inboxThread = {
    id: 'inbox',
    name: 'Inbox',
    kind: 'system',
    order: 0,
    notify: 'all',
    archived: false,
    created_at: '2026-10-01T00:00:00.000Z',
  } as never

  function make(
    opts: { thread?: string; rows?: MessageT[]; unread?: number; readUpto?: number; offline?: boolean } = {},
  ) {
    const thread = opts.thread ?? 'general'
    const client: FakeClient = setup(opts.offline ? { macOffline: true } : {})
    client.store.setState((s) => ({
      ...s,
      threads: thread === 'inbox' && !s.threads.some((t) => t.id === 'inbox') ? [...s.threads, inboxThread] : s.threads,
      messages: { ...s.messages, [thread]: opts.rows ?? [] },
      unread: { [thread]: opts.unread ?? 0 },
      ...(opts.readUpto !== undefined ? { readUpto: { [thread]: opts.readUpto } } : {}),
    }))
    const load = vi.fn(
      async (
        _t: string,
        _before?: number,
      ): Promise<{ hasMore: boolean; unavailable?: 'mac_offline'; stale?: true }> => ({
        hasMore: false,
      }),
    )
    client.loadHistory = load
    return { client, load, thread }
  }
  const open = (client: FakeClient, thread = 'general') =>
    renderWith(<ThreadScreen />, client, `/t/${thread}`, '/t/:thread')
  const put = (client: FakeClient, thread: string, rows: MessageT[]) =>
    act(() => client.store.setState((s) => ({ ...s, messages: { ...s.messages, [thread]: rows } })))

  describe('mark read', () => {
    it('a tab switch does not clear unread while nothing is on screen and the Mac may hold more', async () => {
      const { client, load } = make({ unread: 30, offline: true })
      load.mockResolvedValue({ hasMore: false, unavailable: 'mac_offline' })
      open(client)
      await screen.findByText(/live on your Mac/)
      fireEvent(document, new Event('visibilitychange'))
      expect(client.store.getState().unread.general).toBe(30)
    })
  })

  describe('the "New messages" line', () => {
    it('stays on the first unread message as live replies land', async () => {
      const { client } = make({ rows: range(51, 60), unread: 3, readUpto: 57 })
      open(client)
      const marker = await screen.findByTestId('unread-marker')
      expect(marker.nextElementSibling?.textContent).toContain('message 58')
      put(client, 'general', range(51, 63))
      const after = screen.getByTestId('unread-marker')
      expect(after.nextElementSibling?.textContent).toContain('message 58')
    })

    it('unread above the loaded rows: pages back until the line can be placed, and does not mark them read first', async () => {
      const { client, load } = make({ rows: range(11, 60), unread: 60, readUpto: 0 })
      load.mockImplementation(async () => {
        client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: range(1, 60) } }))
        return { hasMore: false }
      })
      open(client)
      expect(client.store.getState().unread.general).toBe(60) // nothing marked before the page lands
      await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
      const marker = await screen.findByTestId('unread-marker')
      expect(marker.nextElementSibling?.textContent).toContain('message 1')
    })
  })

  describe('loading history', () => {
    it('a long thread retries when the Mac returns after an offline answer', async () => {
      const { client, load } = make({ rows: range(1, 60) })
      load.mockResolvedValueOnce({ hasMore: true, unavailable: 'mac_offline' })
      load.mockResolvedValue({ hasMore: false })
      open(client)
      await userEvent.click(await screen.findByTestId('load-earlier'))
      expect(await screen.findByText(/live on your Mac/)).toBeTruthy()
      expect(load).toHaveBeenCalledTimes(1)
      act(() => client.store.setState((s) => ({ ...s, readySeq: (s.readySeq ?? 0) + 1 })))
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      await waitFor(() => expect(screen.queryByText(/live on your Mac/)).toBeNull())
    })
  })

  describe('a window wiped under an open thread', () => {
    it('asks again instead of saying "No messages yet", and holds the unread', async () => {
      const { client, load } = make({ rows: range(1, 5), unread: 0 })
      load.mockResolvedValueOnce({ hasMore: false })
      load.mockResolvedValue({ hasMore: false, unavailable: 'mac_offline' }) // the Mac has not answered yet
      open(client)
      await waitFor(() => expect(load).toHaveBeenCalledTimes(1))
      await screen.findByText('message 5')
      act(() =>
        client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [] }, unread: { general: 3 } })),
      )
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2))
      expect(screen.queryByText(/No messages yet/)).toBeNull()
      expect(client.store.getState().unread.general).toBe(3)
    })
  })
})
