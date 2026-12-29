import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/App.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { useArrival } from '../../src/features/start/arrival.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

// read once, when App is loaded: without it the sign-in gate stands in front of every route
vi.hoisted(() => vi.stubEnv('VITE_FAKE', '1'))
afterAll(() => vi.unstubAllEnvs())

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
  useArrival.setState({ bell: false })
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }))
  Element.prototype.scrollIntoView = () => {}
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  history.replaceState(null, '', '/')
})

function world(cards = [] as ReturnType<typeof makeCard>[]): FakeClient {
  const client = setup({ cards })
  client.store.setState((s) => ({ ...s, connection: 'online', readySeq: 1 }))
  return client
}

function start(path: string, client = world()) {
  history.replaceState(null, '', path)
  render(<App client={client} storage={createMemoryStorage()} />)
  return client
}

describe('a card that is gone', () => {
  it('lands on the main thread with the sentence', async () => {
    const client = start('/card/nothing-there')
    act(() => client.store.setState((s) => ({ ...s, readySeq: 2 })))
    await waitFor(() => expect(location.pathname).toBe('/t/general'), { timeout: t(8000) })
    await screen.findByTestId('card-gone')
  })

  it('a card that is there opens its thread', async () => {
    const card = makeCard({ thread_id: 'general' })
    start(`/card/${card.id}`, world([card]))
    await screen.findByTestId('thread-screen', {}, { timeout: 5000 })
    expect(location.pathname).toBe(`/card/${card.id}`)
  })
})
