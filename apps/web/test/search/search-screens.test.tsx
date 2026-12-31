import type { MessageT, SearchHitT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter, Link, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { pushRecent, searchCached } from '../../src/features/search/logic.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { ThreadSearchPanel } from '../../src/features/search/ThreadSearchPanel.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import type { SearchClient } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { pageOf, resultsOf } from './captured.ts'

const hit: SearchHitT = {
  message_id: 'm_01JBF40000000000000000000S',
  thread_id: 'general',
  seq: 7,
  author: 'owner',
  kind: 'text',
  via: 'app',
  created_at: '2026-10-28T15:00:00.000Z',
  match_in: 'text',
  snippet: 'meeting notes',
  marks: [],
}

function Links() {
  const navigate = useNavigate()
  return (
    <>
      <Link to="/search" replace={false}>
        Fresh search
      </Link>
      <button type="button" onClick={() => navigate(-1)}>
        Back one entry
      </button>
    </>
  )
}

describe('search filters', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    localStorage.clear()
  })

  describe('paging with a time filter', () => {
    it('keeps the time range fixed when requesting the next page', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const asked: Array<{ after: string | null; cursor: string | null }> = []
      const result = (n: number): SearchHitT => ({
        ...hit,
        snippet: 'transfer',
        message_id: `m_01JBF4000000000000000000${String(n).padStart(2, '0')}`,
      })
      const search: SearchClient = {
        async search(a) {
          asked.push({ after: a.filters.after, cursor: a.cursor })
          // the bridge's rule (query.ts qhash over the filters): a cursor is only valid for the same filters
          if (a.cursor && a.cursor !== `c:${asked[0]?.after}`)
            throw Object.assign(new Error('That page belongs to another search.'), { code: 'bad_query' })
          return a.cursor
            ? { hits: [result(2)], nextCursor: null, totalEstimate: 2, index: 'ready' }
            : { hits: [result(1)], nextCursor: `c:${a.filters.after}`, totalEstimate: 2, index: 'ready' }
        },
        async context() {
          return { messages: [], hasMore: false, hasNewer: false }
        },
      }
      renderWith(<SearchScreen />, Object.assign(setup(), { search }), '/search')
      fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'transfer' } })
      fireEvent.change(screen.getByRole('combobox', { name: 'Time' }), { target: { value: 'week' } })
      expect(asked).toHaveLength(1)
      vi.setSystemTime(Date.now() + 60_000)
      await userEvent.click(await screen.findByRole('button', { name: 'Show more' }))
      await waitFor(() => expect(asked.length).toBe(2))
      expect(asked[1]?.after).toBe(asked[0]?.after)
    })
  })

  describe('offline search and files attached to a share (#1527)', () => {
    const owner = { thread_ids: [], from: 'owner' as const, has_file: null, after: null, before: null }
    const any = { ...owner, from: 'any' as const }
    const msg = (over: Record<string, unknown>) =>
      ({
        id: 'm_01JBF40000000000000000001527',
        thread_id: 'inbox',
        author: 'owner',
        kind: 'text',
        text: 'Lessons for next week',
        format: 'plain',
        attachments: [
          { id: 'a_1527', name: 'oboe-reeds.md', role: 'attachment', kind: 'file', mime: 'text/markdown', size: 10 },
        ],
        via: 'app',
        created_at: new Date().toISOString(),
        ...over,
      }) as unknown as MessageT

    it('a signed share: its note is the owner\'s words, but its attached file names are page material, not "From: You"', () => {
      const msgs = { inbox: [msg({ share_content: { title: 'Lessons' } })] }
      expect(searchCached(msgs, 'oboe', owner)).toEqual([])
      expect(searchCached(msgs, 'oboe', any)).toHaveLength(1)
      expect(searchCached(msgs, 'lessons', owner)).toHaveLength(1) // the note still counts (#1519)
    })
  })
})

describe('search history', () => {
  function mountSearch() {
    window.history.pushState(null, '', '/search')
    const search = vi.fn().mockResolvedValue({ hits: [hit], nextCursor: null, totalEstimate: 1, index: 'ready' })
    const client = Object.assign(createFakeClient(), {
      search: { search, context: async () => ({ messages: [], hasMore: false, hasNewer: false }) },
    })
    render(
      <ClientProvider client={client}>
        <BrowserRouter>
          <Links />
          <Routes>
            <Route path="search" element={<SearchScreen />} />
            <Route path="t/:thread" element={<p>History</p>} />
          </Routes>
        </BrowserRouter>
      </ClientProvider>,
    )
  }

  const box = () => screen.getByRole<HTMLInputElement>('searchbox')

  afterEach(async () => {
    cleanup()
    await clearLocalData(createMemoryStorage())
    window.history.replaceState(null, '', '/')
  })

  describe('search history entries', () => {
    it('clears saved and still-mounted searches on sign-out', async () => {
      mountSearch()
      fireEvent.change(box(), { target: { value: 'first draft' } })
      await userEvent.click(screen.getByRole('link', { name: 'Fresh search' }))
      fireEvent.change(box(), { target: { value: 'second draft' } })
      const second = window.history.state.key
      await clearLocalData(createMemoryStorage())
      await userEvent.click(screen.getByRole('button', { name: 'Back one entry' }))
      await vi.waitFor(() => expect(box().value).toBe(''))
      const previousInput = box()
      window.history.forward()
      await vi.waitFor(() => expect(box()).not.toBe(previousInput))
      expect(window.history.state.key).toBe(second)
      expect(box().value).toBe('')
    })
  })
})

describe('search recents and names', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })
  it('a half-typed word is not kept as Recent; Enter keeps it', async () => {
    const search = vi.fn().mockResolvedValue({ hits: [], nextCursor: null, totalEstimate: 0, index: 'ready' })
    renderWith(<SearchScreen />, Object.assign(setup(), { search: { search } }), '/search')
    const box = screen.getByRole('searchbox')
    fireEvent.change(box, { target: { value: 'inv' } })
    await screen.findByTestId('search-empty')
    fireEvent.change(box, { target: { value: 'invo' } })
    expect(search).toHaveBeenCalledTimes(1)
    expect(localStorage.getItem('talos.search.recent')).toBeNull()
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(search).toHaveBeenCalledTimes(2)
    expect(localStorage.getItem('talos.search.recent')).toBe('["invo"]')
    await screen.findByTestId('search-empty')
    for (const word of ['one', 'two', 'three', 'four', 'five', 'two']) pushRecent(word)
    fireEvent.change(box, { target: { value: '' } })
    const rows = screen.getByTestId('search-recent').querySelectorAll('button')
    expect(Array.from(rows, (r) => r.textContent)).toEqual(['Clear', 'two', 'five', 'four', 'three', 'one'])
    fireEvent.click(screen.getByText('four'))
    expect((box as HTMLInputElement).value).toBe('four')
    fireEvent.change(box, { target: { value: '' } })
    fireEvent.click(screen.getByText('Clear'))
    expect(localStorage.getItem('talos.search.recent')).toBeNull()
  })
  it('keeps a pressed match still and replaces saved hits in place when the Mac answers', async () => {
    const c = setup()
    const messages = pageOf('06-context', 1)
      .messages.slice(0, 3)
      .map((m, i) => ({ ...m, text: `note ${i}` }))
    c.store.setState({ messages: { general: messages } })
    const hits = searchCached({ general: messages }, 'note', {
      thread_ids: [],
      from: 'any',
      has_file: null,
      after: null,
      before: null,
    })
      .slice(0, 2)
      .reverse()
      .map((h) => ({ ...h, snippet: `${h.snippet} updated` }))
    const search = vi.fn().mockResolvedValue({ hits, nextCursor: null, totalEstimate: 2, index: 'ready' })
    renderWith(<ThreadSearchPanel threadId="general" onClose={() => {}} />, Object.assign(c, { search: { search } }))
    const box = screen.getByLabelText('Search this thread', { selector: 'input' })
    fireEvent.change(box, { target: { value: 'note' } })
    const [first, second, last] = screen.getAllByTestId('hit-row')
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
      fireEvent.pointerDown(last!)
      last!.focus()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(search).toHaveBeenCalledTimes(1)
    expect(screen.getAllByTestId('hit-row')).toHaveLength(3)
    fireEvent.pointerUp(last!)
    await waitFor(() => expect(first?.textContent).toContain('updated'))
    const updated = screen.getAllByTestId('hit-row')
    expect(updated).toHaveLength(2)
    expect(updated[0]).toBe(first)
    expect(updated[1]).toBe(second)
  })
  it('both searches name a hit by its own thread, and an app the same way', async () => {
    const c = setup()
    c.store.setState((s) => ({
      ...s,
      threads: [{ ...s.threads[0], id: 'gem', name: 'Gem', agent: 'gemini' } as never],
    }))
    const base = resultsOf('01-relevance', 0).hits[0]
    const hits = [
      { ...base, message_id: 'a', thread_id: 'gem', author: 'agent' },
      { ...base, message_id: 'b', author: 'app' },
    ]
    const search = vi.fn().mockResolvedValue({ hits, nextCursor: null, totalEstimate: 2, index: 'ready' })
    Object.assign(c, { search: { search } })
    renderWith(<ThreadSearchPanel threadId="general" onClose={() => {}} />, c)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
    const rows = (await screen.findAllByTestId('hit-row')).map((r) => r.textContent)
    expect(rows[0]).toContain('Gemini')
    expect(rows[1]).toContain('App')
  })
})

describe('thread search paging', () => {
  it('retains earlier hits when the next page fails and retries the same cursor', async () => {
    const c = setup()
    const hits = Array.from({ length: 55 }, (_, i) => ({
      ...resultsOf('01-relevance', 0).hits[0],
      message_id: String(i),
    }))
    const search = vi
      .fn()
      .mockResolvedValueOnce({ hits: hits.slice(0, 50), nextCursor: 'page2', totalEstimate: 55 })
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValueOnce({ hits: hits.slice(50), nextCursor: null, totalEstimate: 55 })
    Object.assign(c, { search: { search } })
    renderWith(<ThreadSearchPanel threadId="general" onClose={() => {}} />, c)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
    fireEvent.click(await screen.findByRole('button', { name: /^Show all/ }))
    expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
    const more = screen.queryByRole('button', { name: /show more/i })
    expect(more).toBeTruthy()
    fireEvent.click(more!)
    await screen.findByRole('alert')
    expect(screen.getAllByTestId('hit-row')).toHaveLength(50)
    fireEvent.click(screen.getByRole('button', { name: /show more|retry/i }))
    await vi.waitFor(() => expect(screen.getAllByTestId('hit-row')).toHaveLength(55))
    expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'page2', 'page2'])
  })
})
