// The ways into the app now that it has no start page: where each one lands, and whether the bell is open there.
import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { App } from '../../src/App.tsx'
import { resetFirstRun, useFirstRun } from '../../src/features/agent-config/firstRun.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { useArrival } from '../../src/features/start/arrival.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

// read once, when App is loaded: without it the sign-in gate stands in front of every route
vi.hoisted(() => vi.stubEnv('VITE_FAKE', '1'))
afterAll(() => vi.unstubAllEnvs())

const phone = (on: boolean) =>
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: on && q.includes('max-width: 767px'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  }))

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  resetFirstRun()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
  useArrival.setState({ bell: false })
  phone(false)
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

const onMain = () => waitFor(() => expect(location.pathname).toBe('/t/general'))
const popup = async () =>
  expect((await screen.findAllByRole('heading', { name: 'Waiting for you' })).length).toBeGreaterThan(0)
const noPopup = () => expect(screen.queryByRole('heading', { name: 'Waiting for you' })).toBeNull()

describe('a start of the app', () => {
  it('"/" lands on the main thread, bell shut, and replaces the address', async () => {
    const before = history.length
    start('/')
    await onMain()
    await screen.findByTestId('thread-screen', {}, { timeout: 5000 })
    noPopup()
    expect(history.length).toBe(before)
  })

  it('waits while the list is not in, then goes; with no main thread there, the thread list', async () => {
    const client = world()
    const all = client.store.getState().threads
    client.store.setState((s) => ({ ...s, threads: [], readySeq: undefined, connection: 'connecting' }))
    start('/', client)
    await act(async () => {})
    expect(location.pathname).toBe('/')
    act(() =>
      client.store.setState((s) => ({
        ...s,
        threads: all.filter((t) => t.id !== 'general'),
        readySeq: 1,
        connection: 'online',
      })),
    )
    await waitFor(() => expect(location.pathname).toBe('/threads'))
  })

  it('a first start still goes to Welcome, not to the main thread', async () => {
    useFirstRun.setState({ stage: 'pending' })
    const client = world()
    client.store.setState((s) => ({
      ...s,
      devicePinned: true,
      threads: s.threads.filter((t) => t.id !== 'setup'),
      relayFeatures: [...s.relayFeatures, 'readiness/1'],
      presence: { ...s.presence, bridge_online: true, features: ['readiness/1'] },
    }))
    start('/', client)
    await waitFor(() => expect(location.pathname).toBe('/welcome'))
  })
})

describe('old ways in open the bell', () => {
  for (const path of ['/home', '/needs-you', '/?bell=1']) {
    it(`${path}, computer`, async () => {
      start(path)
      await onMain()
      await popup()
      expect(useBellStore.getState().open).toBe('side')
    })
    it(`${path}, phone`, async () => {
      phone(true)
      start(path)
      await onMain()
      await popup()
      expect(useBellStore.getState().open).toBe('phone')
    })
  }
})

describe('a card that is gone', () => {
  it('lands on the main thread with the sentence', async () => {
    const client = start('/card/nothing-there')
    act(() => client.store.setState((s) => ({ ...s, readySeq: 2 })))
    await waitFor(() => expect(location.pathname).toBe('/t/general'), { timeout: t(8000) })
    const line = await screen.findByTestId('card-gone')
    expect(within(line).getByText(/That card is no longer waiting/)).toBeTruthy()
  })

  it('a card that is there opens its thread', async () => {
    const card = makeCard({ thread_id: 'general' })
    start(`/card/${card.id}`, world([card]))
    await screen.findByTestId('thread-screen', {}, { timeout: 5000 })
    expect(location.pathname).toBe(`/card/${card.id}`)
  })
})
