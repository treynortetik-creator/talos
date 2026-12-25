import { type MessageT, SearchHit } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { type ActionCtx, runAction } from '../../src/features/palette/actions.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { resetListSearches } from '../../src/features/search/listSearch.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { resetSearchEntries } from '../../src/features/search/searchEntry.ts'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { setSidebarCollapsed } from '../../src/features/threads/sidebarPref.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { noteOpen } from '../../src/lib/threadOpens.ts'
import { LocationProbe, setup } from '../cards/helpers.tsx'
import { resultsOf } from './captured.ts'

let go: ReturnType<typeof useNavigate>

function Where() {
  const l = useLocation()
  go = useNavigate()
  return (
    <p data-testid="where" data-state={JSON.stringify(l.state)}>
      {l.pathname + l.search}
    </p>
  )
}

function Back() {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(-1)}>
      history back
    </button>
  )
}

// Find inside the open conversation: the bar steps through every match where it stands, on the phone and in a wide window.
// jsdom has no layout: scroll geometry is modelled by hand, so these prove what the app decides, not what an engine paints.
describe('find in conversation', () => {
  const msg = (seq: number, text: string, over: Partial<MessageT> = {}): MessageT => ({
    id: `m_01JBF3V7Q8K2M4N6P8R0S${String(seq).padStart(5, '0')}`,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq,
    created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
    ...over,
  })
  const hit = (m: MessageT) =>
    SearchHit.parse({
      message_id: m.id,
      thread_id: m.thread_id,
      seq: m.seq ?? null,
      author: m.author,
      kind: m.kind,
      via: 'app',
      created_at: m.created_at,
      match_in: 'text',
      snippet: m.text,
      marks: [],
    })

  /** Sixty rows, so nothing pages by itself: a reply with the word twice, then one more further down. */
  const loaded = [
    ...Array.from({ length: 57 }, (_, i) => msg(70 + i, `plain row ${i}`)),
    msg(127, 'An apricot, and another Apricot.'),
    msg(128, 'nothing here'),
    msg(129, 'the last APRICOT'),
  ]

  let phone = true
  beforeEach(() => {
    phone = true
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('max-width') && phone,
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  type Page = { hits: ReturnType<typeof hit>[]; nextCursor: null; totalEstimate: number; index: 'ready' }
  const found = (...ms: MessageT[]): Page => ({
    hits: ms.map(hit),
    nextCursor: null,
    totalEstimate: ms.length,
    index: 'ready',
  })

  function open(answer: Page = found(), rows = loaded) {
    const c = setup()
    const search = vi.fn().mockResolvedValue(answer)
    Object.assign(c, { search: { search } })
    const loadHistory = vi.fn<typeof c.loadHistory>(async () => ({ hasMore: false }))
    c.loadHistory = loadHistory
    c.store.setState((s) => ({ ...s, messages: { ...s.messages, general: rows }, readySeq: 1, connection: 'online' }))
    render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route path="/t/:thread" element={<ThreadScreen />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>,
    )
    return { c, search, loadHistory }
  }

  const box = () => screen.getByPlaceholderText('Find in this thread') as HTMLInputElement
  const count = () => screen.getByTestId('find-count').textContent
  const type = (value: string) => fireEvent.change(box(), { target: { value } })
  // by name in the markup: a role query walks all sixty rows each time it is asked
  const button = (name: string) => {
    const all = Array.from(document.querySelectorAll('button'))
    const el = all.find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)
    if (!el) throw new Error(`no button "${name}"`)
    return el
  }
  const press = (name: string) => fireEvent.click(button(name))
  /** The bar as the shortcut opens it; on the phone the magnifier opens the list of results first. */
  const openBar = async () => {
    await waitFor(() => expect(document.querySelector('[data-testid="thread-screen"]')).toBeTruthy())
    chord()
  }
  /** At the first match, going up waits for the Mac to say whether older messages hold more. */
  const previousReady = () =>
    waitFor(() => expect(button('Previous match').getAttribute('aria-disabled')).toBe('false'))
  const chord = (nav = vi.fn()) => {
    const ctx = { nav, threads: [], currentThreadId: 'general' } as unknown as ActionCtx
    let ran = false
    act(() => {
      ran = runAction({ kind: 'ui', name: 'findInThread' }, ctx)
    })
    return { ran, nav }
  }

  it('the words on buttons are not matches', async () => {
    open()
    await openBar()
    type('copy')
    expect(await screen.findByText('Nothing found yet in the newer messages.')).toBeTruthy()
    expect(count()).toBe('')
  })

  it('a result tapped under the phone magnifier opens the bar in the place of the header, on that message', async () => {
    open(found(loaded[57] as MessageT))
    fireEvent.click(await waitFor(() => button('Search this thread')))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'apricot' } })
    fireEvent.click(await screen.findByTestId('hit-row'))
    await waitFor(() => expect(box().value).toBe('apricot'))
    expect(screen.queryByTestId('thread-search')).toBeNull()
    // the two words in the tapped reply are matches 1 and 2 of 3
    await waitFor(() => expect(count()).toBe('1 of 3'))
  })

  it('on the phone the find bar puts itself in the place of the header, and steps through matches in the chat', async () => {
    open()
    await openBar()
    expect(document.activeElement).toBe(box())
    expect(screen.getByTestId('phone-header').parentElement?.className).toContain('hidden')
    type('apricot')
    await waitFor(() => expect(count()).toMatch(/^\d of 3$/))
    const start = Number(count()?.[0])
    // twice in one reply, once in the last: three stops, and round again
    const seen = [start]
    for (let i = 0; i < 3; i++) {
      press('Next match')
      seen.push(Number(count()?.[0]))
    }
    expect(new Set(seen.slice(0, 3))).toEqual(new Set([1, 2, 3]))
    expect(seen[3]).toBe(start)
    await previousReady()
    press('Previous match')
    expect(Number(count()?.[0])).toBe(seen[2])
    // still the live chat: the words stay, the message box stays, and the address did not move
    expect(box().value).toBe('apricot')
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy()
    expect(screen.getByTestId('location').textContent).toBe('/t/general')
    expect(screen.queryByTestId('context-view')).toBeNull()
    press('Close find')
    expect(screen.queryByTestId('find-bar')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Search this thread' }))
  })

  it('goes back into older messages the Mac found, loads them into the chat and stops on the match', async () => {
    const old = msg(20, 'apricot from long ago')
    const { c, search, loadHistory } = open(found(...loaded.slice(-3, -2), old))
    const pages = [[msg(50, 'middle page')], [old, msg(21, 'after it')]]
    loadHistory.mockImplementation(async () => {
      const page = pages.shift() ?? []
      c.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [...page, ...(s.messages.general ?? [])] },
      }))
      return { hasMore: true }
    })
    await openBar()
    type('apricot')
    await waitFor(() => expect(count()).toMatch(/of 3\+$/))
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ sort: 'newest' }))
    while (!count()?.startsWith('1 ')) press('Previous match')
    expect(loadHistory).not.toHaveBeenCalled()
    press('Previous match')
    await waitFor(() => expect(count()).toBe('1 of 4'))
    expect(loadHistory).toHaveBeenCalledTimes(2)
    expect(screen.getByText('apricot from long ago')).toBeTruthy()
  })

  it.each([
    ['Close find', false, 830],
    // the thread was opened again meanwhile: every open lands at the end, and that is the place from then on
    ['Close find', true, 6000],
  ])('%s goes back to where the owner was reading (thread opened again: %s)', async (leave, again, place) => {
    open()
    const el = await screen.findByTestId('timeline')
    Object.defineProperties(el, { clientHeight: { value: 400 }, scrollHeight: { value: 6000 } })
    const rows = Array.from(el.querySelectorAll<HTMLElement>('[data-msg-id]'))
    // each row is 100 px tall, one under the other, moving with the scroller
    for (const [i, row] of rows.entries())
      row.getBoundingClientRect = () => new DOMRect(0, i * 100 - el.scrollTop, 300, 100)
    const rangeRect = vi.fn(function (this: Range) {
      const row = this.startContainer.parentElement?.closest('[data-msg-id]') as HTMLElement
      return row.getBoundingClientRect()
    })
    Range.prototype.getBoundingClientRect = rangeRect
    el.getBoundingClientRect = () => new DOMRect(0, 0, 300, 400)
    try {
      el.scrollTop = 830
      fireEvent.scroll(el)
      await openBar()
      type('apricot')
      await waitFor(() => expect(count()).toMatch(/of 3$/))
      expect(el.scrollTop).toBeGreaterThan(5000) // the match is on screen
      if (again) act(() => noteOpen('/t/general'))
      press(leave)
      expect(screen.queryByTestId('find-bar')).toBeNull()
      expect(el.scrollTop).toBe(place)
    } finally {
      delete (Range.prototype as Partial<Range>).getBoundingClientRect
    }
  })
})

// #2367: an opened search result has a way back to its results, also when the search ran in the thread list (the sidebar on a
// computer, the menu on a phone), and never a Back button that does nothing.
describe('list search back', () => {
  type Width = 'computer' | 'phone'

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    usePhonePanel.setState({ open: null, path: '', thread: null })
    setSidebarCollapsed(false)
    resetSearchEntries()
    resetListSearches()
  })
  afterEach(() => {
    cleanup()
    setSidebarCollapsed(false)
    window.history.replaceState(null, '', '/')
    vi.unstubAllGlobals()
  })

  const hit = SearchHit.parse({ ...resultsOf('01-relevance', 0).hits[0], thread_id: 'general' })
  const message: MessageT = {
    id: hit.message_id,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: 'The ferry leaves at nine',
    format: 'plain',
    attachments: [],
    via: 'app',
    seq: 1,
    created_at: hit.created_at,
  }
  const where = () => screen.getByTestId('where').textContent

  /** The shell's two thread lists beside the real screens; `start` is where the owner is when the search begins. */
  function mount(width: Width, start: string | { pathname: string; state: unknown }, browser = false) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: width === 'phone' && q.includes('max-width'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
    const c = setup()
    const search = vi.fn(async (_: { q: string }) => ({
      hits: [hit],
      nextCursor: null,
      totalEstimate: 1,
      index: 'ready',
    }))
    const context = vi.fn().mockResolvedValue({ messages: [message], hasMore: false, hasNewer: false })
    Object.assign(c, { search: { search, context } })
    const app: ReactElement = (
      <>
        <Sidebar />
        <PhoneChrome />
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
          <Route path="/search" element={<SearchScreen />} />
          <Route path="*" element={null} />
        </Routes>
        <Where />
      </>
    )
    if (browser) window.history.replaceState(null, '', start as string)
    const Router = browser ? BrowserRouter : MemoryRouter
    render(
      <ClientProvider client={c}>
        <Router {...(browser ? {} : { initialEntries: [start] })}>{app}</Router>
      </ClientProvider>,
    )
    return { search }
  }

  /** The list on screen: jsdom draws no CSS, so the sidebar a phone hides has to be left out by hand. */
  const list = (width: Width) =>
    width === 'phone' ? screen.getByTestId('phone-menu') : screen.getByRole('complementary', { name: 'Sidebar' })
  const box = (width: Width) =>
    within(list(width)).queryByRole('searchbox', { name: 'Search all threads' }) as HTMLInputElement | null

  async function searchAndOpen(width: Width, query: string) {
    if (width === 'phone') act(() => usePhonePanel.getState().set('menu'))
    if (!box(width)) fireEvent.click(within(list(width)).getByTestId('search-threads'))
    fireEvent.change(box(width) as HTMLInputElement, { target: { value: query } })
    fireEvent.click(await within(list(width)).findByTestId('hit-row'))
    await waitFor(() => expect(where()).toBe(`/t/general?m=${hit.message_id}`))
    await screen.findByText('The ferry leaves at nine')
  }
  // the menu makes the screen under it inert, so the arrow is found by its place, not by its role
  const back = () => fireEvent.click(within(screen.getByTestId('context-view')).getByLabelText('Back'))

  async function expectResults(width: Width, query: string) {
    await waitFor(() => expect(width === 'phone' ? usePhonePanel.getState().open : 'sidebar').not.toBeNull())
    await waitFor(() => expect(box(width)?.value).toBe(query))
    expect(await within(list(width)).findByTestId('hit-row')).toBeTruthy()
  }

  /** Lets the navigation and its effects settle first, so an absence is not read too early. */
  async function expectNoResults(width: Width) {
    await act(() => new Promise((done) => setTimeout(done, 20)))
    if (width === 'phone') expect(usePhonePanel.getState().open).toBeNull()
    else expect(box(width)).toBeNull()
  }

  describe.each<Width>(['computer', 'phone'])('Back from a hit of the thread list, on a %s', (width) => {
    it.each(['/t/general', '/settings'])('returns to %s with the query and the results', async (start) => {
      mount(width, start)
      await searchAndOpen(width, 'fake agent')
      back()
      await expectResults(width, 'fake agent')
      expect(where()).toBe(start)
    })

    it('no search comes back after a sign-out', async () => {
      mount(width, '/')
      await searchAndOpen(width, 'fake agent')
      await clearLocalData(createMemoryStorage())
      back()
      await waitFor(() => expect(where()).toBe('/'))
      await expectNoResults(width)
    })
  })

  describe('Back with nothing behind the message', () => {
    const link = `/t/general?m=${hit.message_id}`

    it('goes to the threads after the sign-in page was replaced by the link', async () => {
      mount('computer', '/login', true)
      act(() => void go(link, { replace: true }))
      await screen.findByText('The ferry leaves at nine')
      back()
      await waitFor(() => expect(where()).toBe('/threads'))
    })
  })
})

// The phone's one search: what the Library, the thread search and Browse turns could do is all here.
describe('phone search', () => {
  beforeEach(() => {
    localStorage.clear()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('max-width'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  const sentFile = (n: number, name: string, author: 'agent' | 'owner') => ({
    message_id: `m_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
    thread_id: 'general',
    author,
    created_at: new Date(Date.now() - n * 1000).toISOString(),
    index: 0,
    file: {
      media_id: `md_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
      kind: 'file',
      role: 'attachment',
      mime: 'text/plain',
      name,
      size: 7,
      sha256: 'a'.repeat(64),
    },
    removed: false,
  })

  function open() {
    const client = setup()
    const sent = vi.fn().mockResolvedValue({
      files: [sentFile(1, 'form.txt', 'agent'), sentFile(2, 'lobby.txt', 'owner')],
      nextCursor: null,
      days: 90,
    })
    client.files.sent = sent as never
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route path="/t/:thread" element={<ThreadScreen />} />
            <Route path="/files" element={<p>the folder</p>} />
          </Routes>
          <Back />
          <Where />
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Search this thread' }))
    return { client, sent }
  }
  const panel = () => within(screen.getByTestId('thread-search'))
  /** A file row's name, whole, also when part of it is marked. */
  const fileName = (name: string) => (_: string, el: Element | null) =>
    !!el?.classList.contains('font-medium') && el.textContent === name
  const asked = (sent: ReturnType<typeof vi.fn>) => sent.mock.calls.at(-1)?.[0].filters

  describe('Files tab', () => {
    it('lists this thread from both sides, and All threads is one choice away', async () => {
      const { sent } = open()
      expect(panel().getByRole('tab', { name: 'Files' }).getAttribute('aria-selected')).toBe('true')
      await panel().findByText('form.txt')
      expect(panel().getByText('lobby.txt')).toBeTruthy()
      expect(asked(sent)).toMatchObject({ thread_ids: ['general'], from: 'any' })
      fireEvent.change(panel().getByRole('combobox', { name: 'Which threads' }), { target: { value: '' } })
      await waitFor(() => expect(asked(sent).thread_ids).toEqual([]))
    })
  })

  describe('Conversation tab', () => {
    it('lists the turns newest first, and a tap jumps there and closes', async () => {
      const said = (n: number, author: 'owner' | 'agent', text: string) => ({
        id: `msg_${n}`,
        seq: n,
        author,
        text,
        kind: 'text',
        thread_id: 'general',
        format: 'plain',
        via: 'app',
        created_at: `2026-01-0${n}T12:00:00Z`,
        attachments: [],
      })
      const { client } = open()
      const rows = [said(1, 'owner', 'First ask'), said(2, 'agent', 'First answer'), said(3, 'owner', 'Second ask')]
      client.store.setState((s) => ({ ...s, messages: { general: rows as never } }))
      fireEvent.click(panel().getByRole('tab', { name: 'Conversation' }))
      const list = await panel().findAllByTestId('turn-row')
      expect(list.map((r) => r.textContent?.includes('Second ask'))).toEqual([true, false])
      fireEvent.click(list[1] as HTMLElement)
      await waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
      expect(vi.mocked(Element.prototype.scrollIntoView).mock.instances.at(-1)).toBe(
        screen.getAllByTestId('msg-owner')[0],
      )
    })
  })

  describe('while typing, one list', () => {
    const hit = (n: number) => ({
      ...resultsOf('01-relevance', 0).hits[0],
      thread_id: 'general',
      message_id: `m_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
    })

    it('this chat (three, then all), files, threads by name, then every thread', async () => {
      const { client } = open()
      const hits = [1, 2, 3, 4, 5].map((n) => SearchHit.parse({ ...hit(n), ...(n === 5 ? { thread_id: 'trip' } : {}) }))
      Object.assign(client, {
        search: { search: vi.fn().mockResolvedValue({ hits, nextCursor: null, totalEstimate: 5 }) },
      })
      client.store.setState((s) => ({
        ...s,
        threads: s.threads.map((t) => (t.id === 'general' ? t : { ...t, name: `lobby ${t.id}` })),
      }))
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'lobby' } })
      await waitFor(() => expect(panel().getAllByTestId('hit-row')).toHaveLength(3))
      expect(panel().queryByRole('tablist')).toBeNull()
      fireEvent.click(panel().getByRole('button', { name: 'Show all 5' }))
      expect(panel().getAllByTestId('hit-row')).toHaveLength(5)
      const files = within(panel().getByRole('region', { name: 'Files' }))
      await files.findByText(fileName('lobby.txt'))
      expect(files.queryByText('form.txt')).toBeNull()
      const threads = within(panel().getByRole('region', { name: 'Threads' }))
      expect(threads.getAllByRole('link')[0]?.getAttribute('href')).toMatch(/^\/t\//)
      fireEvent.click(panel().getByRole('button', { name: 'Search all threads for “lobby”' }))
      expect(screen.getByRole('searchbox').getAttribute('aria-label')).toBe('Search all threads')
      fireEvent.click((await panel().findAllByTestId('hit-row')).at(-1) as HTMLElement) // it is in another thread
      await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/t/trip?m=${hits[4]?.message_id}`))
    })
  })

  describe('opening and closing', () => {
    it.each([
      ['the back arrow', () => fireEvent.click(screen.getByRole('button', { name: 'Close search' }))],
      ['history back (the swipe)', () => fireEvent.click(screen.getByRole('button', { name: 'history back' }))],
      ['Escape', () => fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })],
    ])('%s closes it, gives the focus back and drops the words', async (_, close) => {
      open()
      close()
      await waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
      expect(document.activeElement).toBe(screen.getByTestId('thread-search-button'))
      expect(screen.getByTestId('location').textContent).toContain('/t/general')
    })

    it('keeps the whole panel out of a bug report picture', () => {
      open()
      expect(screen.getByTestId('thread-search').hasAttribute('data-no-capture')).toBe(true)
    })
  })
})
