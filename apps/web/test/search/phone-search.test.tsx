// @vitest-environment jsdom
// The phone's one search: what the Library, the thread search and Browse turns could do is all here.
import { SearchHit } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { LocationProbe, setup } from '../cards/helpers.tsx'
import { resultsOf } from './captured.ts'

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

function Back() {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(-1)}>
      history back
    </button>
  )
}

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
    const hits = [1, 2, 3, 4, 5].map((n) => SearchHit.parse(hit(n)))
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
