// @vitest-environment node
// card.code through the REAL socket client against the test relay: the hello lists card-code/1 (so the relay may send this socket the
// frame), the frame reaches `onFrame` listeners and nothing else: it is not in the store's state, not in the saved snapshot (the storage
// the client writes its cache to, every store of it) and not a sequence. A scan with a planted-copy control proves the empty result.
import { CARD_CODE_FEATURE, newUlid } from '@talos-app/protocol'
import { FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, STORE_NAMES, type Storage } from '../src/lib/storage.ts'

const CODE = 'talos-link:relay.example.com/cn_Zq7canaryAAAAAAAAAAAAA/canary-3d9f2b7e1c0a4d58-AAAAAAAAAAAAAAAAAAA'
const CARD = 'c_01JBF3V7Q8K2M4N6P8R0S9AAAA'

let relay: FakeRelay | undefined
let client: SocketClient | undefined
afterEach(async () => {
  client?.close()
  await relay?.stop()
  relay = undefined
  client = undefined
})

async function connect(storage: Storage) {
  relay = await new FakeRelay().start()
  client = createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client?.store.getState().connection === 'online', 4000, 'online')
  return { relay, client }
}
/** Every value of every store the client writes to, as text. */
async function saved(storage: Storage): Promise<string> {
  const all = await Promise.all(STORE_NAMES.map((n) => storage.all(n)))
  return JSON.stringify(all)
}
const HAS = 'canary-3d9f2b7e1c0a4d58'

describe('card.code reaches the page and is kept nowhere', () => {
  it('the hello lists card-code/1', async () => {
    const { relay } = await connect(createMemoryStorage())
    const hello = relay.frames.find((f) => f.raw.type === 'hello')?.raw as { client?: { features?: string[] } }
    expect(hello.client?.features).toContain(CARD_CODE_FEATURE)
  })

  it('a listener gets the frame; the store state, the saved snapshot and the sequence hold none of it', async () => {
    const inner = createMemoryStorage()
    let cachePuts = 0
    const storage: Storage = {
      ...inner,
      put: async (store, key, value) => {
        if (store === 'cache') cachePuts++
        return inner.put(store, key, value)
      },
    }
    const { relay, client } = await connect(storage)
    const got: string[] = []
    client.onFrame('card.code', (f) => void got.push(f.code))
    const seq = client.store.getState().lastSeq
    relay.sendToApps(mkFrame('card.code', { ref: newUlid(), card_id: CARD, code: CODE } as never))
    await waitFor(() => got.length === 1, 4000, 'the frame')
    expect(got).toEqual([CODE])
    // make the client write its snapshot after the frame, then read what it saved
    const before = cachePuts
    client.store.setState((s) => ({ ...s, lastSeq: s.lastSeq }))
    relay.sendToApps(
      mkFrame('status', { thread_id: 'general', state: 'idle', since: new Date().toISOString() } as never),
    )
    await waitFor(() => cachePuts > before, 4000, 'a saved snapshot after the frame')
    expect(JSON.stringify(client.store.getState())).not.toContain(HAS)
    expect(await saved(storage)).not.toContain(HAS)
    expect(client.store.getState().lastSeq).toBe(seq)
    // control: the same scan finds a copy that IS saved
    await storage.put('drafts', 'planted', { text: CODE })
    expect(await saved(storage)).toContain(HAS)
  })
})
