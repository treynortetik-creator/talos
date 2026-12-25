// WP-V2 web: the search screen, hit rows, the offline fallback and the context view, driven by the frames the REAL bridge
// captured (packages/testkit/fixtures/captured/search). `replay.ts` runs the real createSocketSearch over those frames.

import type { MessageT } from '@talos-app/protocol'
import { foldForSearch, newId } from '@talos-app/protocol'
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
import {
  ClientProvider,
  NoAnswerError,
  NotSentError,
  type TalosClient,
  type TalosClientError,
} from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'
import { pageOf } from './captured.ts'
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

  it('Show more pages with the cursor in newest order', async () => {
    mountSearch()
    await userEvent.click(await screen.findByRole('button', { name: /Sorted by best match/ }))
    await type('release')
    await screen.findAllByTestId('hit-row', undefined, { timeout: 3000 })
    const first = screen.getAllByTestId('hit-row').length
    await userEvent.click(await screen.findByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(screen.getAllByTestId('hit-row').length).toBeGreaterThan(first))
  })

  it('a hit opens that message in its thread, and with the Mac offline the page says what it cannot search', async () => {
    mountSearch()
    await type('release')
    fireEvent.click((await screen.findAllByTestId('hit-row', undefined, { timeout: 3000 }))[0] as HTMLElement)
    expect(screen.getByTestId('where').textContent).toMatch(/^\/t\/[^?]+\?m=m_/)
    cleanup()
    mountSearch({ offline: true })
    expect(await screen.findByText(/Needs your Mac for full search/)).toBeTruthy()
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
      expect((await screen.findByRole('alert')).textContent).toMatch(/too many searches/i)
      expect(screen.queryByText(/Showing matches from messages on this device/)).toBeNull()
      expect(screen.queryByTestId('hit-row')).toBeNull()
    } finally {
      client.close()
    }
  })
})

describe('context view on the captured pages', () => {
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
    expect(screen.getByRole('status').textContent).toMatch(/^From General, .*Jump to latest$/)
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

  it('a message that is no longer on the Mac says so', async () => {
    mountContext('projects', 'm_00000000000000000000009999')
    expect(await screen.findByText('That message is no longer on your Mac.', undefined, { timeout: 3000 })).toBeTruthy()
  })
})
