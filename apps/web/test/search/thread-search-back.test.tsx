// #1235: on a phone, Back from a search hit (the message in context) reopens the thread search with its query and results.
import { SearchHit } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { LocationProbe, setup } from '../cards/helpers.tsx'
import { resultsOf } from './captured.ts'

beforeEach(() => {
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

function BackButton() {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(-1)}>
      history back
    </button>
  )
}

it('Back from a hit reopens the phone thread search with the same query and results', async () => {
  const c = setup()
  const hit = SearchHit.parse({ ...resultsOf('01-relevance', 0).hits[0], thread_id: 'general' })
  const search = vi.fn().mockResolvedValue({ hits: [hit], nextCursor: null, totalEstimate: 1 })
  Object.assign(c, { search: { search } })
  render(
    <ClientProvider client={c}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Routes>
          <Route path="/t/:thread" element={<ThreadScreen />} />
        </Routes>
        <BackButton />
        <LocationProbe />
      </MemoryRouter>
    </ClientProvider>,
  )
  fireEvent.click(await screen.findByRole('button', { name: 'Search this thread' }))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Apricot dispatch' } })
  fireEvent.click(await screen.findByTestId('hit-row'))
  await waitFor(() => expect(screen.queryByTestId('thread-search')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'history back' }))
  const box = (await screen.findByRole('searchbox')) as HTMLInputElement
  expect(box.value).toBe('Apricot dispatch')
  expect(await screen.findByTestId('hit-row')).toBeTruthy()
})
