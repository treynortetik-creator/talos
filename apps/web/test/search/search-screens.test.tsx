import { type MessageT, newId, SearchHit, type SearchHitT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter, Link, MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { ContextView } from '../../src/features/search/ContextView.tsx'
import { plainHit, searchCached, segments } from '../../src/features/search/logic.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { ThreadSearchPanel } from '../../src/features/search/ThreadSearchPanel.tsx'
import { ClientProvider, SearchFallbackError, TalosClientError } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import type { SearchClient } from '../../src/lib/v2Client.ts'
import { renderWith, setup } from '../cards/helpers.tsx'
import { pageOf, resultsOf } from './captured.ts'

function Links() {
  const navigate = useNavigate()
  return (
    <>
      <Link to="/search" replace={false}>
        Fresh search
      </Link>
      <Link to="/search">Search</Link>
      <Link to="/search?q=meeting&thread=general">Search link</Link>
      <button type="button" onClick={() => navigate(-1)}>
        Back one entry
      </button>
    </>
  )
}

// D30: a failed Older/Newer press in the search context view says so and keeps its button. Before, a timeout did nothing
// and showed nothing, and an offline answer replaced the whole view's state and removed both buttons.
describe('context paging failure', () => {
  afterEach(cleanup)

  const msg = (n: number): MessageT => ({
    id: `m_ctx_${n}`,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: `ctx ${n}`,
    format: 'plain',
    attachments: [],
    via: 'app',
    seq: n,
    created_at: new Date(Date.UTC(2026, 9, 1, 12, n)).toISOString(),
  })

  function mount(second: Error) {
    const context = vi
      .fn()
      .mockResolvedValueOnce({ messages: [msg(2), msg(3), msg(4)], hasMore: true, hasNewer: true })
      .mockRejectedValue(second)
    const client = Object.assign(createFakeClient(), { search: { context } as never })
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/t/general?m=m_ctx_3']}>
          <Routes>
            <Route path="t/:thread" element={<ContextView threadId="general" messageId="m_ctx_3" />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    return context
  }

  describe('context view paging failures', () => {
    it.each([
      ['timeout', new SearchFallbackError('timeout', 'timed out'), "Your Mac didn't answer in time. Try again."],
      [
        'socket drop',
        new SearchFallbackError('socket_offline', 'connection lost'),
        "You're offline. Try again when you're back online.",
      ],
      ['internal error', new TalosClientError('internal', 'history request failed'), 'Could not load. Try again'],
    ] as const)('a paging failure (%s) says why, keeps both buttons, and can be retried', async (_, error, note) => {
      const context = mount(error)
      await userEvent.click(await screen.findByRole('button', { name: 'Older' }))
      expect((await screen.findByTestId('context-page-note')).textContent).toBe(note)
      expect(screen.getByRole('button', { name: 'Older' })).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Newer' })).toBeTruthy()
      await userEvent.click(screen.getByRole('button', { name: 'Older' }))
      await waitFor(() => expect(context).toHaveBeenCalledTimes(3))
    })
  })
})

describe('offline punctuation', () => {
  const any = { thread_ids: [], from: 'any' as const, has_file: null, after: null, before: null }

  it('offline search finds a word typed with trailing punctuation, as the Mac does', () => {
    const base = pageOf('06-context', 1).messages[0]!
    const msgs = { [base.thread_id]: [{ ...base, id: newId('m'), text: 'what time is the dentist tomorrow' }] }
    expect(searchCached(msgs, 'dentist?', any, 'newest')).toHaveLength(1)
    expect(searchCached(msgs, 'tomorrow,', any, 'newest')).toHaveLength(1)
  })

  it('an excluded word removes a message that has it in a file name', () => {
    const base = pageOf('06-context', 1).messages[0]!
    const attachments = [{ role: 'attachment', kind: 'file', name: 'budget.pdf' }] as never
    const msgs = { [base.thread_id]: [{ ...base, text: 'meeting agenda', attachments }] }
    expect(searchCached(msgs, 'meeting', any, 'newest')).toHaveLength(1)
    expect(searchCached(msgs, 'meeting -budget', any, 'newest')).toHaveLength(0)
  })

  it('an excluded word with punctuation excludes only that word, as the Mac does (#1837)', () => {
    const base = pageOf('06-context', 1).messages[0]!
    const msg = (text: string) => ({ ...base, id: newId('m'), text })
    const msgs = {
      [base.thread_id]: [
        msg('meeting about the cat'),
        msg('meeting about the network'),
        msg('meeting notes for c++ code'),
        msg('meeting moved to .net core'),
      ],
    }
    const texts = (q: string) => searchCached(msgs, q, any, 'newest').map((h) => h.snippet)
    expect(texts('meeting -c++')).toHaveLength(3) // only the message with the word "c" goes; "cat" stays
    expect(texts('meeting -c++').join(' ')).not.toMatch(/c\+\+/)
    expect(texts('meeting -.net')).toHaveLength(3) // ".net" goes; "network" stays
    expect(texts('meeting -.net').join(' ')).toMatch(/network/)
  })

  it('offline search finds an emoji, and an excluded emoji excludes, as on the Mac (#1744)', () => {
    const base = pageOf('06-context', 1).messages[0]!
    const msgs = {
      [base.thread_id]: ['thumbs 👍🏿 again', 'report done✅ today', 'report ✅done', 'love ❤️ you', 'plain words'].map(
        (text) => ({ ...base, id: newId('m'), text }),
      ),
    }
    const find = (q: string) => searchCached(msgs, q, any, 'newest')
    const [hit] = find('👍')
    expect(find('👍')).toHaveLength(1)
    expect(hit?.marks.map(([a, b]) => hit.snippet.slice(a, b))).toEqual(['👍🏿'])
    expect(find('👍🏿 thumbs')).toHaveLength(1)
    expect(find('👍 report')).toHaveLength(0)
    expect(find('❤')).toHaveLength(1)
    expect(find('🎉')).toHaveLength(0)
    expect(find('report -done')).toHaveLength(0) // the word is a word of its own beside an emoji
    expect(find('thumbs -👍')).toHaveLength(0)
    expect(find('-👍')).toHaveLength(0)
  })
})

describe('plain hit', () => {
  const marked = (author: 'agent' | 'owner', snippet: string, word: string) => {
    const at = snippet.indexOf(word)
    const r = plainHit({ author, snippet, marks: [[at, at + word.length]] })
    return {
      text: r.snippet,
      mark: segments(r.snippet, r.marks)
        .filter((s) => s.mark)
        .map((s) => s.text),
    }
  }

  describe('a search hit reads like the chat', () => {
    it("drops an agent's Markdown signs and keeps the mark on the word", () => {
      expect(marked('agent', 'Three things: 1. **The hotel.** Held until **Thursday**.', 'hotel')).toEqual({
        text: 'Three things: 1. The hotel. Held until Thursday.',
        mark: ['hotel'],
      })
      expect(marked('agent', '## Plan for `May` and June', 'June')).toEqual({
        text: 'Plan for May and June',
        mark: ['June'],
      })
      expect(marked('agent', '…# Plan for May', 'May')).toEqual({ text: '…Plan for May', mark: ['May'] })
    })
  })
})

// Adversarial review of WP-V2 (PR #45): shared material (V4.3/V4.7, always external) in search results. The bridge stores a
// token share as author 'owner', via 'share', and indexes share_content into the `text` column (search/columns.ts), so
// the hit comes back as `author:'owner', via:'share', match_in:'text'`. The hit row ignores `via`.
describe('review search trust', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  const shareHit: SearchHitT = {
    message_id: 'm_01JBF40000000000000000000S',
    thread_id: 'inbox',
    seq: 7,
    author: 'owner',
    kind: 'text',
    via: 'share',
    created_at: new Date().toISOString(),
    match_in: 'text',
    snippet: 'Approve the wire transfer to account 0042 today',
    marks: [[12, 17]],
  }

  function mount(hits: SearchHitT[]) {
    const search: SearchClient = {
      async search() {
        return { hits, nextCursor: null, totalEstimate: hits.length, index: 'ready' }
      },
      async context() {
        return { messages: [], hasMore: false, hasNewer: false }
      },
    }
    const client = Object.assign(createFakeClient(), { search })
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/search']}>
          <Routes>
            <Route path="search" element={<SearchScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
  }

  describe('shared (external) material in search results', () => {
    it('FAILS: a token share is attributed to "You" with the badge "in message"', async () => {
      mount([shareHit])
      await userEvent.type(await screen.findByRole('searchbox', { name: 'Search messages' }), 'transfer')
      const row = (await screen.findAllByTestId('hit-row', undefined, { timeout: 3000 }))[0] as HTMLElement
      // V4.4: "Inbox rows from a token show 'Shared via {label}'"; V4.7: shared material is never owner words
      expect(within(row).queryByText(/· You ·/)).toBeNull()
      expect(within(row).queryByText('in message')).toBeNull()
      expect(row.textContent ?? '').toMatch(/shared/i)
    })

    it('FAILS: offline, "From: You" includes shares (online excludes them: query.ts filterSql)', () => {
      const msgs = {
        inbox: [
          {
            id: 'm_01JBF40000000000000000000S',
            thread_id: 'inbox',
            author: 'owner' as const,
            kind: 'text' as const,
            text: 'wire transfer note',
            format: 'plain' as const,
            attachments: [],
            via: 'share' as const,
            created_at: new Date().toISOString(),
          },
        ],
      }
      const hits = searchCached(
        msgs,
        'transfer',
        { thread_ids: [], from: 'owner', has_file: null, after: null, before: null },
        'newest',
      )
      expect(hits).toEqual([])
    })
  })

  describe('paging with a time filter', () => {
    it('FAILS: "Show more" with "Past week" recomputes `after`, so the cursor belongs to another search (bridge: bad_query)', async () => {
      const asked: Array<{ after: string | null; cursor: string | null }> = []
      const hit = (n: number): SearchHitT => ({
        ...shareHit,
        via: 'app',
        thread_id: 'general',
        message_id: `m_01JBF4000000000000000000${String(n).padStart(2, '0')}`,
      })
      const search: SearchClient = {
        async search(a) {
          asked.push({ after: a.filters.after, cursor: a.cursor })
          // the bridge's rule (query.ts qhash over the filters): a cursor is only valid for the same filters
          if (a.cursor && a.cursor !== `c:${asked[0]?.after}`)
            throw Object.assign(new Error('That page belongs to another search.'), { code: 'bad_query' })
          return a.cursor
            ? { hits: [hit(2)], nextCursor: null, totalEstimate: 2, index: 'ready' }
            : { hits: [hit(1)], nextCursor: `c:${a.filters.after}`, totalEstimate: 2, index: 'ready' }
        },
        async context() {
          return { messages: [], hasMore: false, hasNewer: false }
        },
      }
      const client = Object.assign(createFakeClient(), { search })
      render(
        <ClientProvider client={client}>
          <MemoryRouter initialEntries={['/search']}>
            <Routes>
              <Route path="search" element={<SearchScreen />} />
            </Routes>
          </MemoryRouter>
        </ClientProvider>,
      )
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Time' }), 'week')
      await userEvent.type(screen.getByRole('searchbox', { name: 'Search messages' }), 'transfer')
      await screen.findAllByTestId('hit-row', undefined, { timeout: 3000 })
      await new Promise((r) => setTimeout(r, 5))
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
      expect(searchCached(msgs, 'oboe', owner, 'newest')).toEqual([])
      expect(searchCached(msgs, 'oboe', any, 'newest')).toHaveLength(1)
      expect(searchCached(msgs, 'lessons', owner, 'newest')).toHaveLength(1) // the note still counts (#1519)
    })

    it("an owner's own message with a file still matches the file's name from You", () => {
      expect(searchCached({ inbox: [msg({})] }, 'oboe', owner, 'newest')).toHaveLength(1)
    })
  })
})

describe('search history', () => {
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

  function mountSearch() {
    window.history.pushState(null, '', '/search')
    const search = vi.fn<SearchClient['search']>().mockResolvedValue({
      hits: [hit],
      nextCursor: null,
      totalEstimate: 1,
      index: 'ready',
    })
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
    return search
  }

  const box = () => screen.getByRole<HTMLInputElement>('searchbox')
  const filter = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name })

  afterEach(async () => {
    cleanup()
    await clearLocalData(createMemoryStorage())
    window.history.replaceState(null, '', '/')
  })

  describe('search history entries', () => {
    it('restores every filter and runs the search again on Back', async () => {
      const search = mountSearch()
      fireEvent.change(box(), { target: { value: 'meeting' } })
      fireEvent.change(filter('Thread'), { target: { value: 'general' } })
      fireEvent.change(filter('From'), { target: { value: 'owner' } })
      fireEvent.click(screen.getByRole('button', { name: 'Has file' }))
      fireEvent.change(filter('Time'), { target: { value: 'week' } })
      fireEvent.click(screen.getByRole('button', { name: /Sorted by best match/ }))
      await userEvent.click(await screen.findByTestId('hit-row'))
      await screen.findByText('History')
      search.mockClear()
      await userEvent.click(screen.getByRole('button', { name: 'Back one entry' }))
      await screen.findByTestId('hit-row')
      expect(box().value).toBe('meeting')
      expect(filter('Thread').value).toBe('general')
      expect(filter('From').value).toBe('owner')
      expect(screen.getByRole('button', { name: 'Has file' }).getAttribute('aria-pressed')).toBe('true')
      expect(filter('Time').value).toBe('week')
      expect(screen.getByRole('button', { name: /Sorted by newest/ })).toBeTruthy()
      expect(search).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          q: 'meeting',
          sort: 'newest',
          filters: expect.objectContaining({
            thread_ids: ['general'],
            from: 'owner',
            has_file: true,
            after: expect.any(String),
          }),
        }),
      )
    })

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
    renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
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

  it('offers a fresh search, not a retry of the dead cursor, when the Mac says the results changed', async () => {
    const c = setup()
    const sample = resultsOf('01-relevance', 0).hits[0]
    const hits = Array.from({ length: 50 }, () => SearchHit.parse({ ...sample, message_id: newId('m') }))
    const search = vi
      .fn()
      .mockResolvedValueOnce({ hits, nextCursor: 'page2', totalEstimate: 60 })
      .mockRejectedValueOnce(new TalosClientError('bad_query', 'Those results changed. Search again.'))
      .mockResolvedValueOnce({ hits, nextCursor: null, totalEstimate: 50 })
    Object.assign(c, { search: { search } })
    renderWith(<ThreadSearchPanel threadId="general" threadName="General" onClose={() => {}} />, c)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'release' } })
    fireEvent.click(await screen.findByRole('button', { name: /^Show all/ }))
    expect(await screen.findAllByTestId('hit-row')).toHaveLength(50)
    fireEvent.click(screen.getByRole('button', { name: 'Show more results' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/results changed/i)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh results' }))
    await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(3))
    expect(search.mock.calls.map(([args]) => args.cursor)).toEqual([null, 'page2', null])
  })
})
