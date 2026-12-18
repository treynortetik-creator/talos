// @vitest-environment node
// The bridge resends an unacked card.create, so an app can be handed the same card id twice (a second frame, or a catch-up
// after the live one). The card list must hold one card for that id.
import { buildCard, FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

let relay: FakeRelay
let client: SocketClient

beforeEach(async () => {
  relay = await new FakeRelay().start()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

describe('the same card.create applied twice', () => {
  it('leaves one card for that id, with the other card after it', async () => {
    const x = buildCard({ thread_id: 'general' })
    const y = buildCard({ thread_id: 'general' })
    relay.sendToApps(mkFrame('card.create', { card: x }))
    relay.sendToApps(mkFrame('card.create', { card: x }))
    relay.sendToApps(mkFrame('card.create', { card: y }))
    await waitFor(() => client.store.getState().cards.some((c) => c.id === y.id), 2000, 'the later card')
    expect(client.store.getState().cards.map((c) => c.id)).toEqual([x.id, y.id])
  })
})
