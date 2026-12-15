// @vitest-environment node
// A Priority load that is slow must not bring back an item another device finished while it was on the way (#868).
import { newId } from '@talos-app/protocol'
import { FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

let relay: FakeRelay
let client: SocketClient
let release: () => void
let held: Promise<void>
const row = {
  id: `e_${newId('m').slice(2)}`,
  source: 'generic',
  connection: 'cn_aaaaaaaaaaaaaaaaaaaaaa',
  kind: 'generic.note',
  title: 'Build finished',
  summary: 'Something happened',
  actor: {},
  ts: new Date().toISOString(),
  thread: 'inbox',
  work: false,
  priority: 'high',
  state: 'new',
}

beforeEach(async () => {
  relay = await new FakeRelay().start()
  held = new Promise((r) => {
    release = r
  })
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    fetchImpl: (async () => {
      const body = JSON.stringify({ items: [row], counts: { priority: 1, other: 0 } }) // read before the other tab's change
      await held
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

describe('a delayed inbox load', () => {
  it('does not bring back an item finished elsewhere while it was on the way', async () => {
    relay.sendToApps({
      ...mkFrame('inbox.item', { item: row }),
      relay: { seq: 1, received_at: new Date().toISOString() },
    })
    await waitFor(() => client.store.getState().inbox.length === 1, 2000, 'item')
    const load = client.api.inbox('priority')
    relay.sendToApps({
      ...mkFrame('inbox.update', { event_id: row.id, state: 'done', priority: 'high' }),
      relay: { seq: 2, received_at: new Date().toISOString() },
    })
    await waitFor(() => client.store.getState().inbox[0]?.state === 'done', 2000, 'done applied')
    release()
    await load
    expect(client.store.getState().inbox[0]?.state).toBe('done')
  })
})
