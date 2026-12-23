// @vitest-environment jsdom
// The phone's search, the unhappy and the quiet paths: held keys, late answers, errors, opening, and closing.
import { SearchHit } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetSearchTab } from '../../src/features/search/ThreadSearchPanel.tsx'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'
import { resultsOf } from './captured.ts'

const player = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('../../src/features/threads/audioPlayer.ts', async (o) => ({ ...(await o<object>()), open: player.open }))

beforeEach(() => {
  localStorage.clear()
  player.open.mockClear()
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

const sentFile = (n: number, name: string, mime = 'text/plain') => ({
  message_id: `m_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
  thread_id: 'general',
  author: 'agent',
  created_at: new Date(Date.now() - n * 1000).toISOString(),
  index: 0,
  file: {
    media_id: `md_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
    kind: mime.startsWith('audio/') ? 'audio' : 'file',
    role: 'attachment',
    mime,
    name,
    size: 7,
    sha256: 'a'.repeat(64),
  },
  removed: false,
})
const page = (files: unknown[], nextCursor: string | null = null) => ({ files, nextCursor, days: 90 })
const hit = (snippet: string, n = 1) =>
  SearchHit.parse({
    ...resultsOf('01-relevance', 0).hits[0],
    thread_id: 'general',
    message_id: `m_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
    snippet,
    marks: [],
  })

let go: (to: string) => void
function Nav() {
  const nav = useNavigate()
  go = (to) => void nav(to)
  return (
    <button type="button" onClick={() => nav(-1)}>
      history back
    </button>
  )
}

function open(sent = vi.fn().mockResolvedValue(page([sentFile(1, 'form.txt')]))) {
  const client = setup()
  client.files.sent = sent as never
  const messages = [1, 2].map((n) => ({
    id: `m_01JBF3V7Q8K2M4N6P8R0S2000${n}`,
    seq: n,
    author: 'owner',
    text: `ask ${n}`,
    kind: 'text',
    thread_id: 'general',
    format: 'plain',
    via: 'app',
    created_at: `2026-01-0${n}T12:00:00Z`,
    attachments: [],
  }))
  client.store.setState((s) => ({ ...s, messages: { general: messages as never } }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
        </Routes>
        <Nav />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.click(magnifier())
  return { client, sent }
}
const magnifier = () => screen.getByTestId('thread-search-button')
const panel = () => within(screen.getByTestId('thread-search'))
const box = () => screen.getByRole('searchbox') as HTMLInputElement
const type = (value: string) => fireEvent.change(box(), { target: { value } })
const searching = (client: ReturnType<typeof open>['client'], search: unknown) =>
  Object.assign(client, { search: { search } })
const answer = (...hits: unknown[]) => ({ hits, nextCursor: null, totalEstimate: hits.length })

describe('gone', () => {
  const openAHit = async () => {
    const { client } = open()
    // not loaded in the chat, so it opens in its context; a loaded one opens in the find bar
    searching(client, vi.fn().mockResolvedValue(answer(hit('lobby words', 9))))
    type('lobby')
    fireEvent.click(await panel().findByTestId('hit-row'))
    await waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
  }

  it('Back from an opened hit brings the words back, but not after a sign-out', async () => {
    await openAHit()
    fireEvent.click(screen.getByRole('button', { name: 'history back' }))
    expect(box().value).toBe('lobby')
    cleanup()
    await openAHit()
    forgetSearchTab()
    fireEvent.click(screen.getByRole('button', { name: 'history back' }))
    expect(box().value).toBe('')
    expect(panel().queryByTestId('hit-row')).toBeNull()
  })

  it('after a change of thread the words and results are gone', async () => {
    const { client } = open()
    searching(client, vi.fn().mockResolvedValue(answer(hit('lobby words'))))
    const other = client.store.getState().threads.find((t) => t.id !== 'general')?.id as string
    type('lobby')
    await panel().findByTestId('hit-row')
    act(() => go(`/t/${other}`))
    expect(screen.queryByTestId('thread-search')).toBeNull()
    fireEvent.click(magnifier())
    expect(box().value).toBe('')
  })
})

describe('a late answer', () => {
  const held = () => {
    const waiting: Array<(v: unknown) => void> = []
    const search = vi.fn(() => new Promise((r) => waiting.push(r)))
    return { waiting, search }
  }

  it('for an older word never shows', async () => {
    const { client } = open()
    const { waiting, search } = held()
    searching(client, search)
    type('old')
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    type('new')
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2))
    await act(async () => waiting[1]?.(answer(hit('the new one'))))
    await act(async () => waiting[0]?.(answer(hit('the old one', 2))))
    expect(panel().getByTestId('hit-row').textContent).toContain('the new one')
    expect(panel().queryByText(/the old one/)).toBeNull()
  })
})

describe('closing leaves the chat as it was', () => {
  const scroller = () => screen.getByTestId('thread-under-search').querySelector('.overflow-y-auto') as HTMLElement

  it.each([
    ['Back', () => fireEvent.click(screen.getByRole('button', { name: 'Close search' }))],
    ['the swipe', () => fireEvent.click(screen.getByRole('button', { name: 'history back' }))],
    ['Escape', () => fireEvent.keyDown(box(), { key: 'Escape' })],
  ])('%s: same scroller, same place, focus on the magnifier', async (_, close) => {
    open()
    fireEvent.click(screen.getByRole('button', { name: 'Close search' }))
    await waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
    const chat = scroller()
    chat.scrollTop = 140
    fireEvent.click(magnifier())
    close()
    await waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
    expect(scroller()).toBe(chat)
    expect(chat.scrollTop).toBe(140)
    expect(document.activeElement).toBe(magnifier())
  })
})
