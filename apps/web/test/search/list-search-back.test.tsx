// #2367: an opened search result has a way back to its results, also when the search ran in the thread list (the sidebar on a
// computer, the menu on a phone), and never a Back button that does nothing.
import { type MessageT, SearchHit } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearLocalData } from '../../src/features/auth/session.ts'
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
import { setup } from '../cards/helpers.tsx'
import { resultsOf } from './captured.ts'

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
  it.each(['/', '/threads', '/t/general', '/t/general?m=m_01JBF3V7Q8K2M4N6P8R0S2T4AA', '/search', '/settings'])(
    'returns to %s with the query and the results',
    async (start) => {
      mount(width, start)
      await searchAndOpen(width, 'fake agent')
      back()
      await expectResults(width, 'fake agent')
      expect(where()).toBe(start)
    },
  )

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
