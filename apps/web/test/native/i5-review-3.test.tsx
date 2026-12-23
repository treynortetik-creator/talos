// Third round of push regression tests, web side. Each test pins a bug that was found and fixed, unless its name says
// "control". The real App, routes
// and Gate. i5-review-2 seeds the card before mount, so it never meets the case that matters most: a push fires because the
// app is not open, so the card is NOT on the phone yet when the tap lands.
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cardSend, makeCard } from '../cards/helpers.tsx'

vi.setConfig({ testTimeout: 30_000 })

const long = { timeout: 10_000 }
const settle = (ms = 100) => act(() => new Promise<void>((r) => setTimeout(r, ms)))

beforeEach(() => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  Element.prototype.scrollIntoView = () => {} // jsdom has none; Timeline scrolls to the highlighted card
})
afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

type Card = ReturnType<typeof makeCard>

/** A decided card stays in the saved snapshot (socketClient `pickSnapshot`, and `ready` keeps every non-pending card). */
const decided = () => makeCard({ state: 'resolved' })

/** The app as socketClient.ts:1178 leaves it after a restart: the saved snapshot on screen, the socket not ready yet. */
async function coldStart(url: string, snapshot: Card[], arm?: string) {
  vi.stubEnv('VITE_FAKE', '1')
  window.history.pushState({}, '', url)
  const { App } = await import('../../src/App.tsx')
  const { createFakeClient } = await import('../../src/lib/fakeClient.ts')
  const { createMemoryStorage } = await import('../../src/lib/storage.ts')
  const client = createFakeClient()
  client.store.setState((s) => ({ ...s, cards: snapshot, connection: 'connecting' }))
  const resolve = vi.spyOn(client, 'resolveCard')
  // Since the decision to keep the arm out of URLs, the native shell arms the card in memory (onNativePushAction).
  const { armCard, resetArmForTests } = await import('../../src/features/cards/arm.tsx')
  resetArmForTests()
  if (arm) armCard(arm)
  render(<App client={client} storage={createMemoryStorage()} />)
  /** `ready` lands: the connection state first, then the cards, as socketClient.ts:859-860 does it. */
  const ready = (cards: Card[]) =>
    act(async () => {
      client.store.setState((s) => ({ ...s, connection: 'online' }))
      client.store.setState((s) => ({ ...s, cards }))
    })
  return { ready, resolve }
}

describe('I5-R14 a tap on a card the phone has not received yet', () => {
  it('R14 Open waits for the connection and opens the card, with an older card in the snapshot', async () => {
    const older = decided()
    const fresh = makeCard()
    const { ready } = await coldStart(`/card/${fresh.id}`, [older])
    await settle()
    expect(window.location.pathname).toBe(`/card/${fresh.id}`)
    await ready([older, fresh])
    await cardSend(long)
    expect(window.location.pathname).toBe(`/card/${fresh.id}`)
  })

  it('control: Approve on a card that arrives late focuses its button and sends nothing', async () => {
    const older = decided()
    const fresh = makeCard({ risk: 'high' })
    const { ready, resolve } = await coldStart(`/card/${fresh.id}`, [older], fresh.id)
    await settle()
    await ready([older, fresh])
    const button = await cardSend(long)
    await waitFor(() => expect(document.activeElement).toBe(button), long)
    await settle(600)
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('I5-R15 Approve on a card that never arrives', () => {
  it('R15 the card was decided elsewhere: the owner lands on the start page, not a blank page', async () => {
    const older = decided()
    const gone = makeCard({ risk: 'high' })
    const { ready, resolve } = await coldStart(`/card/${gone.id}`, [older], gone.id)
    await settle()
    await ready([older])
    await waitFor(() => expect(window.location.pathname).toBe('/t/general'), long)
    expect(window.location.search).toBe('')
    await waitFor(() => expect(document.querySelector('main')?.childElementCount).toBeGreaterThan(0), long)
    await settle(600)
    expect(resolve).not.toHaveBeenCalled()
  })
})
