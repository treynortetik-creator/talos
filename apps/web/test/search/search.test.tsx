// WP-V2 web: the search screen, hit rows, the offline fallback and the context view, driven by the frames the REAL bridge
// captured (packages/testkit/fixtures/captured/search). `replay.ts` runs the real createSocketSearch over those frames.

import type { MessageT, SearchHitT } from '@talos-app/protocol'
import { foldForSearch, newId, SEARCH_LIMITS } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resetComposer } from '../../src/features/composer/composerStore.ts'
import { ContextView } from '../../src/features/search/ContextView.tsx'
import { DEBOUNCE_MS, searchCached, segments } from '../../src/features/search/logic.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { resetSearchEntries } from '../../src/features/search/searchEntry.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import {
  ClientProvider,
  NoAnswerError,
  NotSentError,
  type TalosClient,
  TalosClientError,
} from '../../src/lib/client.ts'
import { createMetaStore, MetaProvider } from '../../src/lib/connectionMeta.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'
import { pageOf, resultsOf, SCENARIOS } from './captured.ts'
import { replayClient } from './replay.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  resetComposer()
  resetSearchEntries()
})

function Where() {
  const l = useLocation()
  const nav = useNavigate()
  return (
    <>
      <p data-testid="where">{l.pathname + l.search}</p>
      <button type="button" onClick={() => nav(-1)}>
        Browser Back
      </button>
    </>
  )
}

function mountSearch(opts: { offline?: boolean; prefer?: string; socketError?: TalosClientError } = {}) {
  const replay = replayClient(opts.socketError)
  replay.offline = Boolean(opts.offline)
  if (opts.prefer) replay.prefer = opts.prefer
  const client = Object.assign(createFakeClient({ macOffline: opts.offline ?? false }), { search: replay })
  renderSearch(client)
  return { replay, client }
}

function renderSearch(client: TalosClient) {
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/search']}>
        <Routes>
          <Route path="search" element={<SearchScreen />} />
          <Route path="t/:thread" element={<ContextOrThread />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </ClientProvider>,
  )
}
function ContextOrThread() {
  const l = useLocation()
  const m = new URLSearchParams(l.search).get('m')
  const thread = l.pathname.split('/')[2] ?? ''
  return m ? <ContextView threadId={thread} messageId={m} /> : <p data-testid="live">live timeline</p>
}

const type = async (text: string) => {
  const box = await screen.findByRole('searchbox', { name: 'Search messages' })
  await userEvent.type(box, text)
}

describe('logic', () => {
  it('segments cut at marks, clamp bad offsets and never produce HTML', () => {
    expect(segments('a release b', [[2, 9]])).toEqual([
      { text: 'a ', mark: false },
      { text: 'release', mark: true },
      { text: ' b', mark: false },
    ])
    expect(
      segments('abc', [
        [2, 99],
        [-5, 1],
      ])
        .map((s) => s.text)
        .join(''),
    ).toBe('abc')
    expect(segments('x', [[5, 9]])).toEqual([{ text: 'x', mark: false }])
  })

  it('every captured hit has marks that land on its snippet and only plain text', () => {
    for (const sc of Object.values(SCENARIOS))
      for (const st of sc.steps)
        for (const f of st.sent_by_bridge)
          if (f.type === 'search.results')
            for (const h of (f as ReturnType<typeof resultsOf>).hits) {
              expect(h.snippet).not.toMatch(/[]/)
              for (const [, b] of h.marks) expect(b).toBeLessThanOrEqual(h.snippet.length)
            }
  })

  it('searchCached folds case and accents, needs every word, and newest first', () => {
    const mk = (id: string, text: string, at: string): MessageT => ({
      id,
      thread_id: 'general',
      author: 'owner',
      kind: 'text',
      text,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: at,
    })
    const msgs = {
      general: [
        mk('m1', 'Café menu', '2026-10-01T10:00:00.000Z'),
        mk('m2', 'the cafe is closed', '2026-10-02T10:00:00.000Z'),
        mk('m3', 'nothing', '2026-10-03T10:00:00.000Z'),
      ],
    }
    const f = { thread_ids: [], from: 'any' as const, has_file: null, after: null, before: null }
    const hits = searchCached(msgs, 'CAFE', f, 'relevance')
    expect(hits.map((h) => h.message_id)).toEqual(['m2', 'm1'])
    expect(hits[0]?.snippet.slice(...(hits[0].marks[0] as [number, number]))).toBe('cafe')
    expect(searchCached(msgs, 'cafe closed', f, 'relevance')).toHaveLength(1)
    expect(foldForSearch('Café')).toBe('cafe')
  })
})

describe('search screen on the captured frames', () => {
  it('waits for 2 characters and debounces typing into one query', async () => {
    vi.useFakeTimers()
    const { replay } = mountSearch()
    const box = screen.getByRole('searchbox', { name: 'Search messages' })
    fireEvent.change(box, { target: { value: 'r' } })
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS))
    expect(replay.asked).toHaveLength(0)
    fireEvent.change(box, { target: { value: 're' } })
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1))
    fireEvent.change(box, { target: { value: 'release' } })
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1))
    expect(replay.asked).toHaveLength(0)
    await act(() => vi.advanceTimersByTimeAsync(1))
    expect(replay.asked).toEqual([expect.objectContaining({ q: 'release' })])
  })

  it('removes release hits while the replacement query is in flight', async () => {
    const { replay } = mountSearch()
    await type('release')
    await screen.findAllByTestId('hit-row')
    const pending = vi.spyOn(replay, 'search').mockImplementationOnce(() => new Promise(() => {}))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
    await waitFor(() => expect(pending).toHaveBeenCalledOnce())
    expect(screen.queryAllByTestId('hit-row')).toHaveLength(0)
  })

  it('no match: says so; a bad query is an alert, not a crash', async () => {
    mountSearch()
    await type('zzzzzz')
    expect(await screen.findByTestId('search-empty', undefined, { timeout: 3000 })).toBeTruthy()
    expect(screen.getByTestId('search-empty-hint').textContent).toBe(
      'Try fewer words, or set the filters back to All threads and Any time',
    )
    // a long unmatched word wraps inside the phone screen, as the thread menu's line does (#876)
    expect(screen.getByText(/Nothing found for/).className).toContain('[overflow-wrap:anywhere]')
  })

  it('Show more pages with the cursor in newest order', async () => {
    mountSearch()
    await userEvent.click(await screen.findByRole('button', { name: /Sorted by best match/ }))
    await type('release')
    await screen.findAllByTestId('hit-row', undefined, { timeout: 3000 })
    const first = screen.getAllByTestId('hit-row').length
    await userEvent.click(await screen.findByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(screen.getAllByTestId('hit-row').length).toBeGreaterThan(first))
  })

  it('pages all cached matches when the Mac is offline', async () => {
    const { client, replay } = mountSearch({ offline: true })
    const messages: MessageT[] = Array.from({ length: 51 }, (_, i) => ({
      id: `m_${String(i).padStart(26, '0')}`,
      thread_id: 'general',
      author: 'owner',
      kind: 'text',
      text: `meeting note ${i}`,
      format: 'plain',
      attachments: [],
      via: 'app',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    }))
    act(() => client.store.setState({ messages: { general: messages } }))
    await type('meeting')
    const first = await screen.findAllByTestId('hit-row')
    expect(first).toHaveLength(50)
    expect(first[0]?.textContent).toContain('note 50')
    expect(screen.getByText('51 matches')).toBeTruthy()
    const requests = replay.asked.length
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    const all = screen.getAllByTestId('hit-row')
    expect(all).toHaveLength(51)
    expect(all.slice(0, 50)).toEqual(first)
    expect(all[50]?.textContent).toContain('note 0')
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
    expect(replay.asked).toHaveLength(requests)
  })

  it('restores the query and thread after opening a hit and going Back', async () => {
    const { client } = mountSearch({ offline: true })
    await client.sendMessage({ threadId: 'general', text: 'Pick up the release balloons' })
    await type('balloons')
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Thread' }), 'general')
    await userEvent.click(await screen.findByTestId('hit-row'))
    expect(screen.getByTestId('where').textContent).toMatch(/^\/t\/general\?m=/)
    await userEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('balloons')
    expect((screen.getByRole('combobox', { name: 'Thread' }) as HTMLSelectElement).value).toBe('general')
    expect(await screen.findByTestId('hit-row')).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Browser Back' }))
    expect(screen.getByTestId('where').textContent).toBe('/search')
  })

  it('offers a completed cached search in Recent after clearing the box', async () => {
    const { client } = mountSearch({ offline: true })
    await client.sendMessage({ threadId: 'general', text: 'orchard meeting' })
    await type('orchard')
    await screen.findAllByTestId('hit-row')
    await userEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(screen.queryByRole('button', { name: 'orchard' })).toBeTruthy()
  })

  it('remembers the last queries on this device', async () => {
    mountSearch()
    await type('release')
    await screen.findAllByTestId('hit-row', undefined, { timeout: 3000 })
    expect(JSON.parse(localStorage.getItem('talos.search.recent') ?? '[]')).toEqual(['release'])
    cleanup()
    mountSearch()
    expect(await screen.findByText('release', { selector: 'button' })).toBeTruthy()
  })

  it.each([new NotSentError('internal', "You're offline."), new NoAnswerError('internal', 'Connection lost')])(
    'searches this device when the socket reports $message despite Mac presence',
    async (socketError) => {
      const { client, replay } = mountSearch({ socketError })
      await client.sendMessage({ threadId: 'general', text: 'Pick up the release balloons' })
      expect(client.store.getState().presence.bridge_online).toBe(true)
      await type('balloons')
      await waitFor(() => expect(replay.asked).toHaveLength(1))
      expect(await screen.findByText("You're offline. Showing matches from messages on this device.")).toBeTruthy()
      const results = within(screen.getByTestId('search-results'))
      expect(results.getAllByText('balloons', { selector: 'mark' }).length).toBeGreaterThan(0)
    },
  )

  it('searches the Mac again when the socket reconnects', async () => {
    const { client, replay } = mountSearch()
    vi.spyOn(replay, 'search').mockRejectedValueOnce(new TalosClientError('mac_offline'))
    await type('release')
    await screen.findByText(/Showing matches from messages on this device\./)
    act(() => client.store.setState({ connection: 'offline' }))
    expect(client.store.getState().presence.bridge_online).toBe(true)
    act(() => client.store.setState({ connection: 'online' }))
    expect(await screen.findAllByTestId('hit-row')).toHaveLength(resultsOf('01-relevance', 0).hits.length)
    expect(screen.queryByText(/Showing matches from messages on this device\./)).toBeNull()
  })

  it('explains that the Mac timed out while showing matches from this device', async () => {
    const { client } = mountSearch()
    await client.sendMessage({ threadId: 'general', text: 'Pick up the release balloons' })
    vi.useFakeTimers()
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'balloons' } })
    await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS + SEARCH_LIMITS.appTimeoutMs))
    expect(screen.getByText("Your Mac didn't answer in time, so these are only from this device.")).toBeTruthy()
    expect(screen.getAllByText('balloons', { selector: 'mark' }).length).toBeGreaterThan(0)
  })

  it('shows a rate limit from the Mac even when this device has matching messages', async () => {
    const rig = scriptedSockets()
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
    })
    try {
      await client.ensureDevice()
      await client.start({ pinned: true })
      await waitFor(() => expect(client.store.getState().connection).toBe('online'))
      client.store.setState({
        messages: {
          general: [
            {
              id: newId('m'),
              thread_id: 'general',
              author: 'agent',
              kind: 'text',
              text: 'Pick up the release balloons',
              format: 'plain',
              attachments: [],
              via: 'app',
              created_at: new Date().toISOString(),
            },
          ],
        },
      })
      renderSearch(client)
      await type('balloons')
      await waitFor(() => expect(rig.sent('search.query')).toHaveLength(1))
      const ref = rig.sent('search.query')[0]?.id
      act(() => rig.push(mkFrame('error', { ref, code: 'rate_limited', message: 'Search rate exceeded' })))
      expect((await screen.findByRole('alert')).textContent).toBe('Too many searches at once. Give it a few seconds.')
      expect(screen.queryByText(/Showing matches from messages on this device/)).toBeNull()
      expect(screen.queryByTestId('hit-row')).toBeNull()
    } finally {
      client.close()
    }
  })

  it('keeps the first page visible after Show more is rate limited', async () => {
    const { replay } = mountSearch()
    await userEvent.click(screen.getByRole('button', { name: /Sorted by best match/ }))
    await type('release')
    const rows = await screen.findAllByTestId('hit-row')
    vi.spyOn(replay, 'search').mockRejectedValueOnce(new TalosClientError('rate_limited'))
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Too many searches/)
    expect(screen.queryAllByTestId('hit-row')).toHaveLength(rows.length)
    expect(screen.getByRole('button', { name: 'Show more' })).toBeTruthy()
  })

  it('Show more does not list a hit twice when the next page repeats one', async () => {
    const { replay } = mountSearch()
    const sample = resultsOf('01-relevance', 0).hits[0] as SearchHitT
    const one = { ...sample, message_id: newId('m') }
    const two = { ...sample, message_id: newId('m') }
    const three = { ...sample, message_id: newId('m') }
    const page = (hits: SearchHitT[], nextCursor: string | null) =>
      ({ hits, nextCursor, totalEstimate: 3, index: 'ready', tookMs: 1 }) as never
    vi.spyOn(replay, 'search')
      .mockResolvedValueOnce(page([one, two], 'page2'))
      .mockResolvedValueOnce(page([two, three], null))
    await userEvent.click(screen.getByRole('button', { name: /Sorted by best match/ }))
    await type('release')
    expect(await screen.findAllByTestId('hit-row')).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(screen.getAllByTestId('hit-row')).toHaveLength(3))
  })

  it('Show more says the results changed when the Mac no longer has that page, and keeps the rows', async () => {
    const { replay } = mountSearch()
    await userEvent.click(screen.getByRole('button', { name: /Sorted by best match/ }))
    await type('release')
    const rows = await screen.findAllByTestId('hit-row')
    vi.spyOn(replay, 'search').mockRejectedValueOnce(
      new TalosClientError('bad_query', 'Those results changed. Search again.'),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Show more' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/results changed.*search again/i)
    expect(screen.queryAllByTestId('hit-row')).toHaveLength(rows.length)
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
  })
})

describe('context view on the captured pages', () => {
  it.each([
    ['dropped socket', false, "You're offline. Try again when you're back online."],
    ['timeout', true, "Your Mac didn't answer in time. Showing messages from this device."],
    ['internal refusal', true, "Couldn't load that conversation."],
  ] as const)('handles a history request ending in %s (cached: %s)', async (ending, cached, note) => {
    const rig = scriptedSockets()
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://scripted.invalid/ws',
      WebSocketImpl: rig.Impl,
      isOnline: () => true,
    })
    try {
      await client.ensureDevice()
      await client.start({ pinned: true })
      await waitFor(() => expect(client.store.getState().connection).toBe('online'))
      const page = pageOf('06-context', 1)
      const anchor = page.messages.find((m) => m.id === page.anchor_id)
      if (!anchor) throw new Error('Missing captured history anchor')
      if (cached) client.store.setState({ messages: { general: [anchor] } })
      if (ending === 'timeout') vi.useFakeTimers()
      render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={[`/t/general?m=${anchor.id}`]}>
            <ContextOrThread />
          </MemoryRouter>
        </ClientProvider>,
      )
      await vi.waitFor(() => expect(rig.sent('history.request')).toHaveLength(1))
      if (ending === 'timeout') await act(() => vi.advanceTimersByTimeAsync(SEARCH_LIMITS.appTimeoutMs))
      else if (ending === 'dropped socket') await act(async () => rig.drop())
      else {
        const ref = rig.sent('history.request')[0]?.id
        await act(async () => rig.push(mkFrame('error', { ref, code: 'internal', message: "Your Mac didn't answer." })))
      }
      expect(screen.getByText(note)).toBeTruthy()
      if (cached && ending !== 'internal refusal')
        expect(screen.getByText('The needle is in this message.')).toBeTruthy()
      else expect(screen.queryByText('The needle is in this message.')).toBeNull()
      if (ending === 'timeout' && !cached) {
        expect(screen.getByRole('alert').textContent).toBe(note)
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await vi.waitFor(() => expect(rig.sent('history.request')).toHaveLength(2))
        expect(rig.sent('history.request')[1]).toMatchObject({ thread_id: 'general', around_id: anchor.id })
      }
    } finally {
      client.close()
    }
  })

  function mountContext(thread: string, id: string, threadRoute = <ContextOrThread />) {
    const replay = replayClient()
    const client = Object.assign(createFakeClient(), { search: replay })
    const before = JSON.stringify(client.store.getState().messages)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[`/t/${thread}?m=${id}`]}>
          <Routes>
            <Route path="t/:thread" element={threadRoute} />
          </Routes>
          <Where />
        </MemoryRouter>
      </ClientProvider>,
    )
    return { replay, client, before }
  }

  it('opens around the anchor, highlights it, pages Older and Newer, and leaves the live timeline alone', async () => {
    const anchor = (pageOf('06-context', 1).anchor_id ?? '') as string
    expect(anchor).toMatch(/^m_/)
    const { client, before } = mountContext('general', anchor)
    const list = await screen.findByTestId('context-list', undefined, { timeout: 3000 })
    await waitFor(() => expect(within(list).getByText('The needle is in this message.')).toBeTruthy())
    expect(screen.getByText('Showing a past conversation')).toBeTruthy()
    const shown = () => list.querySelectorAll('[id^="ctx-"]').length
    const n0 = shown()
    expect(n0).toBe(pageOf('06-context', 1).messages.length)
    await userEvent.click(screen.getByRole('button', { name: 'Older' }))
    await waitFor(() => expect(shown()).toBeGreaterThan(n0))
    await userEvent.click(screen.getByRole('button', { name: 'Newer' }))
    await waitFor(() => expect(shown()).toBeGreaterThan(n0 + 19))
    // none of it went into the live store
    expect(JSON.stringify(client.store.getState().messages)).toBe(before)
    expect(screen.queryByRole('textbox')).toBeNull() // no composer
  })

  it('centres the hit once and keeps the reading position on both history pages', async () => {
    const scrollIntoView = vi.fn()
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = scrollIntoView
    try {
      mountContext('general', pageOf('06-context', 1).anchor_id ?? '')
      await screen.findByText('The needle is in this message.')
      expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'center' })
      const list = screen.getByTestId('context-list')
      expect(list.classList.contains('[overflow-anchor:none]')).toBe(false)
      const rows = () => Array.from(list.querySelectorAll('[id^="ctx-"]'))
      const first = rows()[0] as HTMLElement
      const firstCount = rows().length
      list.scrollTop = 60
      vi.spyOn(first, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, 120 + rows().indexOf(first) * 40 - list.scrollTop, 200, 40),
      )
      const readingTop = first.getBoundingClientRect().top
      await userEvent.click(screen.getByRole('button', { name: 'Older' }))
      await waitFor(() => expect(rows().length).toBeGreaterThan(firstCount))
      expect(first.getBoundingClientRect().top).toBe(readingTop)
      const afterOlder = rows().length
      const scrollTop = list.scrollTop
      await userEvent.click(screen.getByRole('button', { name: 'Newer' }))
      await waitFor(() => expect(rows().length).toBeGreaterThan(afterOlder))
      expect(list.scrollTop).toBe(scrollTop)
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('at the end: "You\'re up to date" and Jump to latest is primary; it returns to the live thread', async () => {
    const anchor = (pageOf('06-context', 0).anchor_id ?? '') as string
    mountContext('projects', anchor)
    expect(await screen.findByText("You're up to date", undefined, { timeout: 3000 })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/t/projects'))
  })

  it.each(['send', 'cancel'] as const)('quotes the opened message and clears the quote on %s', async (action) => {
    const anchor = pageOf('06-context', 1).anchor_id ?? ''
    const { client } = mountContext('general', anchor, <ThreadScreen />)
    const send = vi.spyOn(client, 'sendMessage')
    await userEvent.click(await screen.findByRole('button', { name: 'Reply in thread' }))
    expect((await screen.findByTestId('reply-bar')).textContent).toContain('The needle is in this message.')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }))
    if (action === 'cancel') await userEvent.click(screen.getByRole('button', { name: 'Cancel reply' }))
    fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'yes' } })
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0]).toMatchObject({ threadId: 'general', text: 'yes' })
    expect(send.mock.calls[0]?.[0].replyTo).toBe(action === 'send' ? anchor : undefined)
    await waitFor(() => expect(screen.queryByTestId('reply-bar')).toBeNull())
  })

  it.each(['sending', 'token share', 'removed from cache'] as const)(
    'offers no history reply while the message is %s',
    async (reason) => {
      const id = newId('m')
      const message: MessageT = {
        id,
        thread_id: 'general',
        author: 'owner',
        kind: 'text',
        text: 'The history message',
        format: 'plain',
        attachments: [],
        via: reason === 'token share' ? 'share' : 'app',
        ...(reason === 'sending' || reason === 'removed from cache' ? { receipt: 'sent' as const } : {}),
        created_at: new Date().toISOString(),
      }
      const meta = createMetaStore()
      if (reason === 'sending') meta.setState({ queuedIds: [id] })
      const search = replayClient()
      const offline = reason === 'sending' || reason === 'removed from cache'
      if (offline) {
        search.context = async () => {
          throw new TalosClientError('mac_offline', 'Your Mac is offline.')
        }
      } else {
        search.context = async () => ({
          messages: [message],
          hasMore: false,
          hasNewer: false,
        })
      }
      const client = Object.assign(createFakeClient(), { search })
      client.store.setState({ messages: { general: [message] } })
      render(
        <ClientProvider client={client}>
          <MetaProvider store={meta}>
            <MemoryRouter initialEntries={[`/t/general?m=${id}`]}>
              <Routes>
                <Route path="t/:thread" element={<ThreadScreen />} />
              </Routes>
            </MemoryRouter>
          </MetaProvider>
        </ClientProvider>,
      )
      if (offline) await screen.findByText('Your Mac is offline. Showing messages from this device.')
      else await screen.findByText("You're up to date")
      if (reason === 'removed from cache') {
        expect(screen.getByRole('button', { name: 'Reply in thread' })).toBeTruthy()
        act(() => client.store.setState({ messages: {} }))
      }
      expect(screen.queryByRole('button', { name: 'Reply in thread' })).toBeNull()
    },
  )

  it('a message that is no longer on the Mac says so', async () => {
    mountContext('projects', 'm_00000000000000000000009999')
    expect(await screen.findByText('That message is no longer on your Mac.', undefined, { timeout: 3000 })).toBeTruthy()
  })
})

it('an open offline context can recover when the Mac returns', async () => {
  const anchor = pageOf('06-context', 1).messages[0]!
  const client = createFakeClient({ macOffline: true })
  client.store.setState({ messages: {} })
  vi.spyOn(client.search, 'context')
    .mockRejectedValueOnce(new TalosClientError('mac_offline'))
    .mockResolvedValue({ messages: [anchor], hasMore: false, hasNewer: false })
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ContextView threadId="general" messageId={anchor.id} />
      </MemoryRouter>
    </ClientProvider>,
  )
  await screen.findByText(/Your Mac is offline/)
  act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: true } })))
  const retry = screen.queryByRole('button', { name: /retry|try again/i })
  if (retry) fireEvent.click(retry)
  await waitFor(() => expect(document.getElementById(`ctx-${anchor.id}`)).toBeTruthy())
})

async function mountCachedContext(length: number, anchorIndex: number) {
  const client = createFakeClient({ macOffline: true })
  const base = pageOf('06-context', 1).messages[0]!
  const rows = Array.from({ length }, (_, i) => ({
    ...base,
    id: newId('m'),
    thread_id: 'general',
    seq: i + 1,
    text: `cached line ${i}`,
  }))
  client.store.setState({ messages: { general: rows } })
  const context = vi.spyOn(client.search, 'context').mockRejectedValue(new TalosClientError('mac_offline'))
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ContextView threadId="general" messageId={rows[anchorIndex]!.id} />
      </MemoryRouter>
    </ClientProvider>,
  )
  await screen.findByText(`cached line ${anchorIndex}`)
  return { rows, context }
}

it('offline context lets the reader reach the preceding cached message', async () => {
  await mountCachedContext(27, 26)
  const older = screen.queryByRole('button', { name: 'Older' })
  if (older) fireEvent.click(older)
  expect(screen.queryByText('cached line 0')).toBeTruthy()
})

it('pages both ways within cached context without asking the Mac again', async () => {
  const { rows, context } = await mountCachedContext(78, 26)
  expect(screen.queryByText('cached line 0')).toBeNull()
  expect(screen.queryByText('cached line 77')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Newer' }))
  expect(screen.getByText('cached line 76')).toBeTruthy()
  expect(screen.queryByText('cached line 77')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Older' }))
  expect(screen.queryByRole('button', { name: 'Older' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Newer' }))
  expect(screen.queryByRole('button', { name: 'Newer' })).toBeNull()
  const visible = screen.getByTestId('context-list').querySelectorAll('[id^="ctx-"]')
  expect(Array.from(visible, (row) => row.id)).toEqual(rows.map((row) => `ctx-${row.id}`))
  expect(context).toHaveBeenCalledTimes(1)
})

it('thread search warns when an empty response comes from an incomplete index', async () => {
  const { ThreadSearchPanel } = await import('../../src/features/search/ThreadSearchPanel.tsx')
  const client = createFakeClient()
  vi.spyOn(client.search, 'search').mockResolvedValue({
    hits: [],
    totalEstimate: 0,
    nextCursor: null,
    index: 'indexing',
  })
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
  await screen.findByTestId('thread-search-empty')
  expect(screen.getByTestId('thread-search-results').textContent).toMatch(/index|results may be missing/i)
})

it('reports the exact count for one thousand cached matches', async () => {
  const { client } = mountSearch({ offline: true })
  const base = pageOf('06-context', 1).messages[0]!
  const rows = Array.from({ length: 1000 }, () => ({ ...base, id: newId('m'), text: 'orchard' }))
  act(() => client.store.setState({ messages: { general: rows } }))
  await type('orchard')
  await screen.findAllByTestId('hit-row')
  const count = within(screen.getByTestId('search-results'))
    .getAllByRole('status')
    .map((s) => s.textContent)
    .find((text) => /1,?000/.test(text ?? ''))
  expect(count).toMatch(/^1,?000 matches$/)
})

it('identifies an app-authored result as an app in search', async () => {
  const { Message } = await import('@talos-app/protocol')
  const { default: frame } = await import('../../../../packages/protocol/fixtures/frames/reply.app_view.json')
  const m = Message.parse(frame.message)
  expect(m.author).toBe('app')
  const { client } = mountSearch({ offline: true })
  act(() => client.store.setState({ messages: { [m.thread_id]: [m] } }))
  await type('your note')
  const row = await screen.findByTestId('hit-row')
  expect(row.textContent).toContain(m.text)
  expect(row.textContent).not.toContain(' · System · ')
})

it('thread search explains a timeout with the Mac online', async () => {
  const { ThreadSearchPanel } = await import('../../src/features/search/ThreadSearchPanel.tsx')
  const { SearchFallbackError } = await import('../../src/lib/client.ts')
  const client = createFakeClient()
  const request = vi
    .spyOn(client.search, 'search')
    .mockRejectedValueOnce(new SearchFallbackError('timeout', 'Timed out'))
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
  await waitFor(() => expect(screen.getByTestId('thread-search-status').textContent).toContain('on this device'))
  expect(request).toHaveBeenCalledOnce()
  expect(screen.getByTestId('thread-search-status').textContent).toMatch(/timed out|didn.t answer|timeout/i)
})

it('refreshes thread search after the socket reconnects with Mac presence unchanged', async () => {
  const { ThreadSearchPanel } = await import('../../src/features/search/ThreadSearchPanel.tsx')
  const { SearchFallbackError } = await import('../../src/lib/client.ts')
  const client = createFakeClient()
  const request = vi
    .spyOn(client.search, 'search')
    .mockRejectedValueOnce(new SearchFallbackError('socket_offline', 'Connection lost'))
  vi.useFakeTimers()
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
  await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS))
  expect(screen.getByTestId('thread-search-status').textContent).toContain('on this device')
  act(() => client.store.setState({ connection: 'offline' }))
  act(() => client.store.setState({ connection: 'online' }))
  expect(client.store.getState().presence.bridge_online).toBe(true)
  await act(() => vi.advanceTimersByTimeAsync(DEBOUNCE_MS))
  expect(request).toHaveBeenCalledTimes(2)
})

it('counts all cached thread matches when only fifty rows fit on the page', async () => {
  const { ThreadSearchPanel } = await import('../../src/features/search/ThreadSearchPanel.tsx')
  const client = createFakeClient({ macOffline: true })
  const base = pageOf('06-context', 1).messages[0]!
  const rows = Array.from({ length: 51 }, () => ({ ...base, id: newId('m'), text: 'orchard' }))
  client.store.setState({ messages: { [base.thread_id]: rows } })
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ThreadSearchPanel threadId={base.thread_id} threadName="General" onClose={() => {}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'orchard' } })
  expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
  expect(screen.getByTestId('thread-search-status').textContent).toContain('51 matches')
})

it('includes the matched word in a cached snippet after decomposed accents', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const text = 'é'.repeat(220) + ' orchard'
  const filters = { thread_ids: [], from: 'any' as const, has_file: null, after: null, before: null }
  const hits = searchCached({ general: [{ ...base, text }] }, 'orchard', filters, 'newest')
  expect(hits).toHaveLength(1)
  expect(hits[0]?.snippet).toContain('orchard')
})

it('orders cached hits by instant across UTC offsets', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const earlier = { ...base, id: newId('m'), text: 'orchard', created_at: '2026-01-02T00:15:00+02:00' }
  const later = { ...earlier, id: newId('m'), created_at: '2026-01-01T23:00:00Z' }
  const filters = { thread_ids: [], from: 'any' as const, has_file: null, after: null, before: null }
  expect(Date.parse(earlier.created_at)).toBeLessThan(Date.parse(later.created_at))
  const hits = searchCached({ general: [earlier, later] }, 'orchard', filters, 'newest')
  expect(hits.map((h) => h.created_at)).toEqual([later.created_at, earlier.created_at])
})
