import type { SearchHitT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { BrowserRouter, Link, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
import { SearchScreen } from '../../src/features/search/SearchScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import type { SearchClient } from '../../src/lib/v2Client.ts'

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
      <Link to="/search">Search</Link>
      <Link to="/search?q=meeting&thread=general">Search link</Link>
      <button type="button" onClick={() => navigate(-1)}>
        Back one entry
      </button>
    </>
  )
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
  it('keeps typed text and filter changes out of the address and history writes', async () => {
    mountSearch()
    const length = window.history.length
    const replace = vi.spyOn(window.history, 'replaceState')
    try {
      await userEvent.type(box(), 'meeting')
      await userEvent.selectOptions(filter('Thread'), 'general')
      expect(window.location.pathname + window.location.search).toBe('/search')
      expect(window.history.length).toBe(length)
      expect(replace).not.toHaveBeenCalled()
    } finally {
      replace.mockRestore()
    }
  })

  it('keeps every character typed in one tick', () => {
    mountSearch()
    const input = box()
    const typed = 'abcdefghijklmnopqrst'
    act(() => {
      for (const char of typed) fireEvent.change(input, { target: { value: input.value + char } })
    })
    expect(input.value).toBe(typed)
  })

  it('keeps the fields when a link replaces the current search entry', async () => {
    mountSearch()
    fireEvent.change(box(), { target: { value: 'meeting' } })
    fireEvent.change(filter('Thread'), { target: { value: 'general' } })
    fireEvent.change(filter('From'), { target: { value: 'owner' } })
    const priorKey = window.history.state.key
    const length = window.history.length
    await userEvent.click(screen.getByRole('link', { name: 'Search' }))
    expect(window.history.state.key).not.toBe(priorKey)
    expect(window.history.length).toBe(length)
    expect(box().value).toBe('meeting')
    expect(filter('Thread').value).toBe('general')
    expect(filter('From').value).toBe('owner')
    await userEvent.click(await screen.findByTestId('hit-row'))
    await screen.findByText('History')
    await userEvent.click(screen.getByRole('button', { name: 'Back one entry' }))
    await screen.findByTestId('hit-row')
    expect(box().value).toBe('meeting')
    expect(filter('Thread').value).toBe('general')
    expect(filter('From').value).toBe('owner')
  })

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

  it('starts from the address on a link opened while search is mounted', async () => {
    mountSearch()
    fireEvent.change(box(), { target: { value: 'private notes' } })
    await userEvent.click(screen.getByRole('link', { name: 'Search link' }))
    expect(box().value).toBe('meeting')
    expect(filter('Thread').value).toBe('general')
    fireEvent.change(box(), { target: { value: 'edited meeting' } })
    fireEvent.change(filter('Thread'), { target: { value: '' } })
    expect(window.location.search).toBe('?q=meeting&thread=general')
    await userEvent.click(screen.getByRole('link', { name: 'Fresh search' }))
    expect(box().value).toBe('')
    expect(filter('Thread').value).toBe('')
    await userEvent.click(screen.getByRole('button', { name: 'Back one entry' }))
    await screen.findByTestId('hit-row')
    expect(box().value).toBe('edited meeting')
    expect(filter('Thread').value).toBe('')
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
