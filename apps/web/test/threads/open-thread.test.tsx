import {
  AgentConfig,
  type AgentConfigT,
  type CardT,
  composePermissionCard,
  type MessageT,
  newId,
  THREAD_SESSIONS_FEATURE,
  type WorkerStatusItemT,
} from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter, MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePalette } from '../../src/features/palette/store.ts'
import { PANES_QUERY } from '../../src/features/panes/Panes.tsx'
import { JumpCorner } from '../../src/features/threads/JumpCorner.tsx'
import { ThreadBanner } from '../../src/features/threads/ThreadBanner.tsx'
import { ThreadScreen, ThreadView } from '../../src/features/threads/ThreadScreen.tsx'
import { DIAL_WAIT_MS, OFFLINE_WAIT_MS } from '../../src/features/threads/useMissingThread.ts'
import { setChatWidth } from '../../src/lib/chatWidth.ts'
import { ClientProvider, type ClientState } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import {
  RELAY_DOWN_GRACE_MS,
  RELAY_UP_STABLE_MS,
  resetLinkShownForTests,
  setLinkGraceForTests,
} from '../../src/lib/linkShown.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setTextSize } from '../../src/lib/theme.ts'
import { Shell } from '../../src/Shell.tsx'
import { ToastProvider, ToastViewport } from '../../src/ui/toast.tsx'
import { LocationProbe, makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

describe('banner history', () => {
  let client: SocketClient | undefined

  afterEach(() => {
    cleanup()
    client?.close()
    window.history.replaceState(null, '', '/')
  })

  const reply = (text: string): MessageT => ({
    id: newId('m'),
    author: 'agent',
    thread_id: 'general',
    kind: 'text',
    text,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: new Date().toISOString(),
  })

  const liveReply = (seq: number, text: string) => ({
    ...mkFrame('reply', { message: reply(text) }),
    relay: { seq, received_at: new Date().toISOString() },
  })

  it('keeps replies unread in history and opens the live timeline from the banner', async () => {
    const rig = scriptedSockets({
      server_seq: 0,
      threads: [
        {
          id: 'general',
          name: 'General',
          kind: 'fixed',
          order: 0,
          notify: 'all',
          archived: false,
          created_at: new Date().toISOString(),
        },
      ],
    })
    const socket = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
    })
    client = socket
    await socket.ensureDevice()
    await socket.start({ pinned: true })
    await waitFor(() => expect(socket.store.getState().connection).toBe('online'))
    rig.push(liveReply(1, 'Already unread'))
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(1))

    const anchor = reply('Older conversation')
    window.history.replaceState(null, '', `/t/general?m=${anchor.id}`)
    render(
      <ClientProvider client={socket}>
        <BrowserRouter>
          <ToastProvider>
            <ThreadBanner />
            <ToastViewport />
            <Routes>
              <Route path="t/:thread" element={<ThreadScreen />} />
            </Routes>
          </ToastProvider>
        </BrowserRouter>
      </ClientProvider>,
    )

    await waitFor(() => expect(rig.sent('history.request')).toHaveLength(1))
    const request = rig.sent('history.request')[0]
    act(() =>
      rig.push(
        mkFrame('history.page', {
          request_id: request?.request_id,
          thread_id: 'general',
          messages: [anchor],
          has_more: false,
          has_newer: true,
        }),
      ),
    )
    await screen.findByText('Older conversation')
    expect(socket.store.getState().unread.general).toBe(1)
    expect(rig.sent('thread.read')).toEqual([])

    act(() => rig.push(liveReply(2, 'New while in history')))
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(2))
    expect((await screen.findByTestId('thread-banner')).textContent).toContain('New while in history')
    fireEvent.click(screen.getByTestId('thread-banner-open'))
    await screen.findByTestId('thread-screen')
    expect(window.location.pathname + window.location.search).toBe('/t/general')
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(0))
    await waitFor(() => expect(rig.sent('thread.read').at(-1)?.up_to_seq).toBe(2))

    act(() => rig.push(liveReply(3, 'New while live')))
    await screen.findByText('New while live')
    await waitFor(() => expect(socket.store.getState().unread.general).toBe(0))
    expect(screen.queryByTestId('thread-banner')).toBeNull()
  })
})

// `/card/:id` is where a "Needs you" notification lands, and it draws the card's whole thread (App.tsx CardScreen renders
// ThreadView). The session chip, the phone panels and the reply banner all treat that as "this thread is on screen". Shell
// does not: it takes the thread on screen from the `/t/:thread` match only. So on `/card/:id`
//  - the iPhone shell is told no thread is being viewed (`TalosPush.setViewing({thread: null})`), and a reply in the very
//    thread the owner is reading arrives as a system notification;
//  - the keyboard and the palette get no current thread: "Search this thread" (Ctrl/Cmd+F) does nothing and is not listed.
describe('card route is the thread on screen', () => {
  const CARD_ID = 'c_00000000000000000000000001'
  const scope = globalThis as unknown as Record<string, unknown>
  const viewing: Array<string | null> = []

  beforeEach(() => {
    viewing.length = 0
    Element.prototype.scrollIntoView = vi.fn() // jsdom has none
    // the iPhone shell with its push plugin
    scope.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { TalosPush: { setViewing: async (a: { thread: string | null }) => void viewing.push(a.thread) } },
    }
  })
  afterEach(() => {
    cleanup()
    delete scope.Capacitor
    usePalette.getState().close()
  })

  function open(route: string) {
    const client = setup({ cards: [makeCard({ id: CARD_ID, thread_id: 'general' })] })
    return render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[route]}>
            <Routes>
              <Route element={<Shell />}>
                <Route path="t/:thread" element={<ThreadScreen />} />
                {/* what App.tsx's CardScreen renders once the card is in the store */}
                <Route path="card/:id" element={<ThreadView threadId="general" highlightCard={CARD_ID} />} />
                <Route path="search" element={<div />} />
              </Route>
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
  }

  describe('the thread shown on /card/:id counts as the thread on screen', () => {
    it('the iPhone shell is told which thread is being viewed on /card/:id', async () => {
      open(`/card/${CARD_ID}`)
      await screen.findByTestId('thread-screen')
      await waitFor(() => expect(viewing.length).toBeGreaterThan(0))
      expect(viewing.at(-1)).toBe('general')
    })

    // one of the two is this platform's chord (Ctrl off a Mac, Cmd on one)
    const pressFind = () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', ctrlKey: true, cancelable: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyF', key: 'f', metaKey: true, cancelable: true }))
    }

    it('Ctrl+F searches the thread shown on /card/:id', async () => {
      open(`/card/${CARD_ID}`)
      await screen.findByTestId('thread-screen')
      pressFind()
      // in the conversation itself: the find bar opens and the address stays
      expect(await screen.findByRole('searchbox', { name: 'Find in this thread' })).toBeTruthy()
      expect(screen.getByTestId('location').textContent).not.toBe('/search')
    })
  })
})

// `/t/:thread` for a thread that is not in the list: it waits while the relay may still name it, and leads to the thread list
// only once the relay has answered without it. With no connection it says so, and never decides.
describe('missing thread', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  function open(first: Partial<ClientState>, id = 'trip') {
    const client = setup()
    const put = (s: Partial<ClientState>) => act(() => client.store.setState(s))
    put(first)
    const known = client.store.getState().threads
    const trip = { ...known.find((t) => t.id === 'general')!, id: 'trip', name: 'Trip' }
    render(
      <StorageProvider storage={createMemoryStorage()}>
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[`/t/${id}`]}>
            <Routes>
              <Route path="/t/:thread" element={<ThreadScreen />} />
              <Route path="/threads" element={<div data-testid="list" />} />
            </Routes>
            <LocationProbe />
          </MemoryRouter>
        </ClientProvider>
      </StorageProvider>,
    )
    const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms))
    return { put, wait, known, trip, atList: () => screen.queryByTestId('list') !== null }
  }

  it('connecting: waits, says so, and opens the thread `ready` brings', () => {
    const t = open({ connection: 'connecting' })
    t.wait(DIAL_WAIT_MS - 1000)
    expect(t.atList()).toBe(false)
    expect(screen.getByText('Loading…')).toBeTruthy()
    t.put({ connection: 'online', readySeq: 1, threads: [...t.known, t.trip] })
    expect(screen.getByTestId('thread-screen')).toBeTruthy()
  })

  it('connecting: a `ready` without the thread leads to the list at once', () => {
    const t = open({ connection: 'connecting' })
    t.put({ connection: 'online', readySeq: 1, catchingUp: false })
    expect(t.atList()).toBe(true)
  })

  const cutOff = () => screen.queryByText(/Talos is not connected/) !== null
  const linkToList = () => screen.getByRole('link', { name: 'Threads' }).getAttribute('href')

  it('offline: says so after a moment, with a way to the list, and still opens the thread a late `ready` brings', () => {
    const t = open({ connection: 'offline' })
    t.wait(OFFLINE_WAIT_MS - 500)
    expect(cutOff()).toBe(false)
    t.put({ connection: 'connecting' })
    t.wait(OFFLINE_WAIT_MS)
    expect(cutOff()).toBe(false)
    t.put({ connection: 'offline' })
    t.wait(OFFLINE_WAIT_MS)
    expect(cutOff()).toBe(true)
    expect(linkToList()).toBe('/threads')
    t.wait(3_600_000)
    expect(t.atList()).toBe(false)
    t.put({ connection: 'online', readySeq: 1, threads: [...t.known, t.trip] })
    expect(screen.getByTestId('thread-screen')).toBeTruthy()
  })

  it('an open thread stays open through a long drop', () => {
    const t = open({ connection: 'online', readySeq: 3 }, 'general')
    t.put({ connection: 'offline' })
    t.wait(3_600_000)
    expect(screen.getByTestId('thread-screen')).toBeTruthy()
  })

  it('a thread removed while it is open leads to the list at once', () => {
    const t = open({ connection: 'online', readySeq: 3 }, 'general')
    expect(screen.getByTestId('thread-screen')).toBeTruthy()
    t.put({ threads: t.known.filter((x) => x.id !== 'general') })
    expect(t.atList()).toBe(true)
  })
})

describe('turn outline', () => {
  function message(seq: number, author: MessageT['author'], text: string, kind: MessageT['kind'] = 'text'): MessageT {
    return {
      id: `msg_${seq}`,
      seq,
      author,
      text,
      kind,
      thread_id: 'general',
      format: 'plain',
      via: 'app',
      created_at: '2026-10-01T12:00:00Z',
      attachments: [],
    }
  }

  it('previews the final answer for each owner prompt and jumps to the selected message', async () => {
    const client = setup()
    const rows = [
      message(1, 'owner', 'Same prompt'),
      message(2, 'agent', 'Checking'),
      message(3, 'agent', 'Ready'),
      message(4, 'owner', 'Card title', 'card'),
      message(5, 'owner', 'Same prompt'),
    ]
    client.store.setState((s) => ({ ...s, messages: { general: rows } }))
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
    const rail = screen.queryByRole('button', { name: /Jump to message/ })
    expect(rail).toBeTruthy()
    if (!rail) return
    fireEvent.focus(rail)
    fireEvent.keyDown(rail, { key: 'Home' })
    expect(rail.textContent).toContain('Ready')
    expect(rail.textContent).not.toContain('Checking')
    fireEvent.keyDown(rail, { key: 'ArrowDown' })
    act(() =>
      client.store.setState((s) => ({ ...s, messages: { general: [message(0, 'owner', 'Earlier prompt'), ...rows] } })),
    )
    fireEvent.keyDown(rail, { key: 'Enter' })
    expect(scroll.mock.instances.at(-1)).toBe(screen.getAllByTestId('msg-owner').at(-1))
  })
})

// The thread header (#2350) stays on one row (CH02), the phone's keeps the thread name at the largest
// text (CH04), and neither says Idle while the Mac is away (CH08). jsdom has no layout, so widths are given by hand.
// The phone header (features/phone/PhoneHeader.tsx) folds nothing: its buttons have a fixed size.
describe('header one row', () => {
  const row = (seq: number, author: MessageT['author'], text: string): MessageT => ({
    id: `msg_${seq}`,
    seq,
    author,
    text,
    kind: 'text',
    thread_id: 'general',
    format: 'plain',
    via: 'app',
    created_at: '2026-10-01T12:00:00Z',
    attachments: [],
  })
  const twoTurns = [row(1, 'owner', 'First'), row(2, 'agent', 'One'), row(3, 'owner', 'Second'), row(4, 'agent', 'Two')]

  /** A computed style with some values given by hand. */
  const styleWith = (style: CSSStyleDeclaration, given: Record<string, string>) =>
    new Proxy(style, {
      get: (s, k) => {
        const v: unknown = given[k as string] ?? Reflect.get(s, k, s)
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v
      },
    })

  const screenIs = (query: string | null) =>
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q === query,
      addEventListener() {},
      removeEventListener() {},
    }))

  /** The header is `width` px wide, of which `endPad` px on the right are kept clear for the usage chip. */
  function headerIs(width: number, endPad = 0) {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
    const real = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo)
      return el.tagName === 'HEADER' ? styleWith(style, { paddingRight: `${endPad}px` }) : style
    })
  }

  function open(client: FakeClient = setup(), messages = twoTurns) {
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: messages } }))
    renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
    return client
  }
  const setMac = (client: FakeClient, online: boolean) =>
    act(() => client.store.setState((s) => ({ ...s, presence: { ...s.presence, bridge_online: online } })))

  beforeEach(() => {
    resetLinkShownForTests()
    setTextSize('default')
    setChatWidth('comfortable')
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        cb: (entries: unknown[]) => void
        constructor(cb: (entries: unknown[]) => void) {
          this.cb = cb
        }
        observe() {
          this.cb([])
        }
        disconnect() {}
        unobserve() {}
      },
    )
  })
  afterEach(() => {
    setTextSize('default')
    setChatWidth('comfortable')
    setLinkGraceForTests(0)
    resetLinkShownForTests()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  /**
   * The header takes its buttons away as the status, the cards, the text size or the width change. What the owner has open must
   * not close with them.
   */
  describe('what is open stays open when the header folds', () => {
    const trip = 'trip'
    const at = () => new Date().toISOString()
    const workers = (client: FakeClient, item: Partial<WorkerStatusItemT>) =>
      act(async () =>
        client.emit('workers.status', {
          status: {
            supported: true,
            supervisor_online: true,
            threads: [{ thread_id: trip, state: 'live', ...item }],
            governor: { state: 'ok' },
            at: at(),
          },
        }),
      )
    const busy = (client: FakeClient) => workers(client, { state: 'busy', turn_started_at: at() })
    const permission = (): CardT =>
      composePermissionCard({
        request: { request_id: 'abcde', tool_name: 'Bash', description: 'Run the tests', input_preview: '{}' },
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T4E0',
        thread_id: trip,
        now: Date.now(),
        client_version: '2.1.312',
      })
    const cards = (client: FakeClient, list: CardT[]) =>
      act(() => client.store.setState((s) => ({ ...s, cards: list })))

    /** A thread with its own session, working. */
    async function openDedicated() {
      const client = setup()
      const cur = client.store.getState().config as AgentConfigT
      const own = {
        id: trip,
        name: 'Trip',
        kind: 'fixed',
        order: 2,
        notify: 'all',
        archived: false,
        created_at: '2026-10-28T00:00:00.000Z',
        session: 'dedicated',
      }
      const config = AgentConfig.parse({ ...cur, threads: [...cur.threads, own], dedicated: { enabled: true } })
      client.store.setState((s) => ({
        ...s,
        config,
        threads: config.threads,
        presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
        messages: { ...s.messages, [trip]: twoTurns.map((m) => ({ ...m, thread_id: trip })) },
      }))
      renderWith(<ThreadScreen />, client, `/t/${trip}`, '/t/:thread')
      await busy(client)
      return client
    }

    const laptopBare = () => {
      screenIs(null)
      headerIs(408, 192)
      setTextSize('largest')
    }
    describe('the details of the thread’s own session, at the largest text on a narrow wide header', () => {
      it('stay open when a card arrives, and offer the request', async () => {
        laptopBare()
        const client = await openDedicated()
        await userEvent.click(screen.getByTestId('phone-session-pill'))
        const sheet = await screen.findByTestId('session-sheet')
        expect(within(sheet).queryByTestId('session-open-request')).toBeNull()
        const card = permission()
        cards(client, [card])
        expect(screen.queryByTestId('phone-session-pill')).toBeNull()
        expect(screen.getByTestId('session-sheet')).toBe(sheet)
        expect(within(sheet).getByTestId('session-open-request').getAttribute('href')).toBe(`/card/${card.id}`)
        await userEvent.click(within(sheet).getByRole('button', { name: 'Close' }))
        await waitFor(() => expect(screen.queryByTestId('session-sheet')).toBeNull())
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Thread menu' })))
      })
    })
  })

  describe('CH08: the header does not say Idle while the Mac is away', () => {
    it('the wide header says Mac offline, and Idle again once the Mac is back', () => {
      screenIs(PANES_QUERY)
      const client = open()
      expect(screen.getByTestId('status-word').textContent).toBe('Idle')
      setMac(client, false)
      expect(screen.getByTestId('status-word').textContent).toBe('Mac offline')
      setMac(client, true)
      expect(screen.getByTestId('status-word').textContent).toBe('Idle')
    })
    it('says Not connected, not Idle, once the drop is shown; Idle again after a stable reconnect', () => {
      setLinkGraceForTests(null)
      vi.useFakeTimers({ shouldAdvanceTime: true })
      screenIs(PANES_QUERY)
      const client = open()
      const after = (connection: ClientState['connection'], ms: number) => {
        act(() => client.store.setState({ connection }))
        act(() => void vi.advanceTimersByTime(ms))
        return screen.getByTestId('status-word').textContent
      }
      expect(after('online', 0)).toBe('Idle')
      expect(after('unreachable', RELAY_DOWN_GRACE_MS + 1_000)).toBe('Not connected')
      expect(after('online', RELAY_UP_STABLE_MS + 1_000)).toBe('Idle')
    })
  })
})

// The Jump to latest arrow is never over a card's button.
describe('jump over card', () => {
  let under: Element[] = []
  const look = vi.fn((_x: number, _y: number) => under)

  beforeEach(() => {
    under = []
    look.mockClear()
    Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: look })
  })
  afterEach(() => {
    cleanup()
    Reflect.deleteProperty(document, 'elementsFromPoint')
    document.body.innerHTML = ''
  })

  const cardButton = () => {
    const card = document.createElement('article')
    card.dataset.cardId = 'c1'
    const button = document.createElement('button')
    card.append(button)
    document.body.append(card)
    return button
  }
  const arrow = () => screen.getByTestId('jump-to-latest')
  const scroll = () => document.dispatchEvent(new Event('scroll'))

  it('hides over a card’s button and comes back once the place is free', async () => {
    under = [cardButton()]
    render(<JumpCorner show fresh={0} onJump={() => {}} />)
    await waitFor(() => expect(arrow().className).toContain('invisible'))
    under = []
    scroll()
    await waitFor(() => expect(arrow().className).not.toContain('invisible'))
  })
})
