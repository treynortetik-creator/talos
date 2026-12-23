// `/t/:thread` for a thread that is not in the list: it waits while the relay may still name it, and leads to the thread list
// only once the relay has answered without it. With no connection it says so, and never decides.
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { DIAL_WAIT_MS, OFFLINE_WAIT_MS } from '../../src/features/threads/useMissingThread.ts'
import { ClientProvider, type ClientState } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { LocationProbe, setup } from '../cards/helpers.tsx'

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
