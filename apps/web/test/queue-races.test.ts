// @vitest-environment node
// Races in the offline message queue. Each case injects the failure for real, in the storage object or the upload the
// client uses, at the one await where the old code lost a message, resurrected a deleted one, or let order change.
import { FakeBridge, FakeRelay, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deleteDeviceKey } from '../src/lib/deviceKey.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'
import { keepsUnsent } from '../src/lib/unsent.ts'

vi.setConfig({ testTimeout: t(40_000) })
let relay: FakeRelay
let bridge: FakeBridge
let storage: Storage
let online = false
let client: SocketClient

type Row = { id: string; clientMsgId: string; bytes: string; writtenAt?: number | null; order: number; kind?: string }
type Hooks = {
  beforePut?: (store: string, key: string, value: unknown) => Promise<void> | void
}
let hooks: Hooks = {}

function hookedStorage(): Storage {
  const inner = createMemoryStorage()
  return {
    ...inner,
    async put(store, key, value) {
      await hooks.beforePut?.(store, key, value)
      return inner.put(store, key, value)
    },
  }
}

/** A socket that swallows the frames `lose` picks: the client believes they went out, the relay never sees them. */
let lose: ((frame: string) => boolean) | undefined
class LossyWS extends WebSocket {
  override send(data: string | BufferSource | Blob) {
    if (typeof data === 'string' && lose?.(data)) return
    super.send(data)
  }
}

const make = (flushRetryMs = 60) =>
  createSocketClient({
    storage,
    WebSocketImpl: LossyWS as unknown as typeof WebSocket,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => online,
    flushRetryMs,
  })

beforeEach(async () => {
  hooks = {}
  lose = undefined
  relay = await new FakeRelay().start()
  storage = hookedStorage()
  online = false
  client = make()
  const key = await client.ensureDevice()
  bridge = await new FakeBridge({
    relayWs: relay.wsBase,
    key: relay.bridgeKey,
    pinnedDevices: { [key.deviceId]: key.publicJwk },
  }).connect()
  await client.start({ pinned: true })
})
afterEach(async () => {
  client.close()
  await bridge.close()
  await relay.stop()
})

const rows = () => storage.all<Row>('outbox')
const fromApp = (type: string) => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === type)
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  let hit!: () => void
  const hitP = new Promise<void>((r) => {
    hit = r
  })
  return { wait, open, hit, hitP }
}

async function reopen(flushRetryMs?: number) {
  client.close()
  online = true
  client = make(flushRetryMs)
  await client.start({ pinned: true })
}
it('drains a closed tab’s offline message once when the other tabs reconnect without reloading', async () => {
  const sibling = make()
  const observer = make()
  const tabs = [client, sibling, observer]
  const sawReply = (text: string) => observer.store.getState().messages.general?.some((m) => m.text === `echo: ${text}`)
  try {
    online = true
    client.reconnect()
    await Promise.all([sibling.start({ pinned: true }), observer.start({ pinned: true })])
    await waitFor(() => tabs.every((tab) => tab.store.getState().connection === 'online'), 4000, 'tabs online')

    online = false
    relay.dropApps()
    await waitFor(() => tabs.every((tab) => tab.store.getState().connection === 'offline'), 4000, 'tabs offline')
    const queued = await client.sendMessage({ threadId: 'general', text: 'queued by the closed tab' })
    expect(queued.state).toBe('queued')
    client.close()

    online = true
    sibling.reconnect()
    observer.reconnect()
    await sibling.sendMessage({ threadId: 'general', text: 'sent by surviving tab' })
    await waitFor(() => sawReply('sent by surviving tab') === true, 4000, 'fresh reply')
    await vi.waitFor(() => expect(sawReply('queued by the closed tab')).toBe(true))
    await vi.waitFor(async () => expect(await rows()).toHaveLength(0))
    const deliveries = bridge.notified.filter((f) => f.type === 'message' && f.client_msg_id === queued.clientMsgId)
    expect(deliveries).toHaveLength(1)
  } finally {
    sibling.close()
    observer.close()
  }
})

it('keeps the only copy when the session expires while marking a message as written', async () => {
  await reopen()
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  hooks.beforePut = (s, _k, v) => {
    if (s === 'outbox' && typeof (v as Row).writtenAt === 'number') client.close({ keepQueue: true })
  }
  const res = await client.sendMessage({ threadId: 'general', text: 'do not lose me' })
  expect(res.state).toBe('queued')
  expect((await rows()).map((r) => r.clientMsgId)).toEqual([res.clientMsgId])
})

describe('a close that lands while a message is first being saved', () => {
  /** The close arrives during the one write that saves the signed message (the one with no write time yet). */
  const closeDuringFirstSave = (keepQueue: boolean) => {
    hooks.beforePut = (s, _k, v) => {
      if (s === 'outbox' && (v as Row).writtenAt === null) client.close(keepQueue ? { keepQueue: true } : undefined)
    }
  }

  it.each([['expired'], ['signed_in_again']])(
    'reason %s: the row stays, the caller is told it is queued, and it goes out once after sign-in with the same key',
    async (reason) => {
      closeDuringFirstSave(keepsUnsent(reason))
      const res = await client.sendMessage({ threadId: 'general', text: 'pressed as it expired' })
      expect(res.state).toBe('queued') // not a failure: the words are not handed back as well
      const left = await rows()
      expect(left).toHaveLength(1)
      expect(left[0]?.clientMsgId).toBe(res.clientMsgId)
      hooks = {}
      await reopen() // signed back in on the same device key
      await waitFor(() => fromApp('message').length === 1, 6000, 'sent after sign-in')
      await vi.waitFor(async () => expect(await rows()).toHaveLength(0), { timeout: 6000 })
      expect(fromApp('message')).toHaveLength(1)
    },
  )

  it('with the device key replaced meanwhile, the row is removed with a notice and nothing is sent', async () => {
    closeDuringFirstSave(true)
    await client.sendMessage({ threadId: 'general', text: 'under the old key' })
    expect(await rows()).toHaveLength(1)
    hooks = {}
    await deleteDeviceKey(storage)
    await make().ensureDevice() // a new key
    await reopen()
    await vi.waitFor(async () => expect(await rows()).toHaveLength(0), { timeout: 6000 })
    const notice = Object.values(client.store.getState().messages)
      .flat()
      .find((m) => m.author === 'system')
    expect(notice?.text).toMatch(/1 message that was waiting was removed/)
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    expect(fromApp('message')).toHaveLength(0)
  })

  it('a sign-out takes the row back out and the caller gets a failure', async () => {
    closeDuringFirstSave(false)
    await expect(client.sendMessage({ threadId: 'general', text: 'gone with the sign-out' })).rejects.toThrow()
    expect(await rows()).toHaveLength(0)
  })
})

describe('a discard while the queue is flushing', () => {
  it('is not undone in storage by a write that was already in flight, and the message is not sent', async () => {
    await client.sendMessage({ threadId: 'general', text: 'changed my mind' })
    const g = gate()
    hooks.beforePut = async (s, _k, v) => {
      if (s === 'outbox' && typeof (v as Row).writtenAt === 'number') {
        g.hit()
        await g.wait
      }
    }
    const id = (await rows())[0]?.clientMsgId as string
    await reopen()
    await g.hitP
    const discarded = client.discardMessage(id)
    g.open()
    await discarded
    expect(await rows()).toHaveLength(0)
    await client.sendMessage({ threadId: 'general', text: 'control' })
    await waitFor(() => fromApp('message').some((f) => f.raw.text === 'control'), 4000, 'control delivered')
    expect(fromApp('message').map((f) => f.raw.text)).toEqual(['control'])
  })
})

it('a flush pass stops when the connection changes, so a later message never overtakes one the old socket lost (#728)', async () => {
  const first = await client.sendMessage({ threadId: 'general', text: 'first' })
  const second = await client.sendMessage({ threadId: 'general', text: 'second' })
  expect([first.state, second.state]).toEqual(['queued', 'queued'])
  // socket 1 loses the first frame; the second one's written-mark save is held while the client reconnects
  let lostFirst = false
  lose = (frame) => {
    if (lostFirst || !frame.includes('"first"')) return false
    lostFirst = true
    return true
  }
  const held = gate()
  hooks.beforePut = async (s, _key, v) => {
    const row = v as Row
    if (s === 'outbox' && row.clientMsgId === second.clientMsgId && typeof row.writtenAt === 'number') {
      held.hit()
      await held.wait
    }
  }
  await reopen()
  await held.hitP
  const before = client.store.getState().readySeq ?? 0
  client.reconnect()
  await waitFor(() => (client.store.getState().readySeq ?? 0) > before, 4000, 'replacement socket ready')
  held.open()
  await waitFor(() => fromApp('message').length >= 2, 6000, 'both messages reach the relay')
  expect(fromApp('message').map((f) => f.raw.text)).toEqual(['first', 'second'])
})

it('keeps a new send behind an offline message being flushed', async () => {
  const earlier = await client.sendMessage({ threadId: 'general', text: 'first' })
  const writing = gate()
  const savingLater = gate()
  hooks.beforePut = async (s, _key, v) => {
    if (s !== 'outbox') return
    const row = v as Row
    if (row.clientMsgId === earlier.clientMsgId && typeof row.writtenAt === 'number') {
      writing.hit()
      await writing.wait
    } else if (row.clientMsgId !== earlier.clientMsgId && row.writtenAt === null) {
      savingLater.hit()
    }
  }
  await reopen()
  await writing.hitP
  const later = client.sendMessage({ threadId: 'general', text: 'second' })
  try {
    await savingLater.hitP
    // Let the live send finish its storage work while the older write is still held.
    await new Promise<void>((resolve) => setImmediate(resolve))
  } finally {
    writing.open()
  }
  expect((await later).state).toBe('sent')
  await waitFor(() => fromApp('message').length === 2, 4000, 'both sends')
  expect(fromApp('message').map((f) => f.raw.text)).toEqual(['first', 'second'])
})

it(
  'keeps a failed message waiting for the owner across a page reload',
  async () => {
    const first = await client.sendMessage({ threadId: 'general', text: 'wait for my retry' })
    hooks.beforePut = (s, _k, v) => {
      if (s === 'outbox' && typeof (v as Row).writtenAt === 'number')
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
    }
    await reopen()
    await waitFor(() => client.meta.getState().failed[first.clientMsgId] === 'retry', 4000, 'retry offered')
    expect(fromApp('message')).toHaveLength(0)
    hooks = {} // storage works again
    await reopen() // fresh client over the same saved queue, no Retry tap
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    await client.sendMessage({ threadId: 'general', text: 'control' })
    await waitFor(() => fromApp('message').some((f) => f.raw.text === 'control'), 4000, 'control delivered')
    expect(fromApp('message').map((f) => f.raw.text)).not.toContain('wait for my retry')
  },
  t(40000),
)

describe('a Delete whose stored copy fails to go (#470)', () => {
  /** A failed message, then storage whose first outbox delete aborts. Returns the message id. */
  async function failedWithAbortingDelete(text: string) {
    const msg = await client.sendMessage({ threadId: 'general', text })
    hooks.beforePut = (s, _k, v) => {
      if (s === 'outbox' && typeof (v as Row).writtenAt === 'number') throw new Error('write refused')
    }
    await reopen()
    await waitFor(() => client.meta.getState().failed[msg.clientMsgId] === 'retry', 4000, 'Delete available')
    hooks = {}
    const original = storage.del.bind(storage)
    let failOnce = true
    storage.del = async (s, key) => {
      if (s === 'outbox' && failOnce) {
        failOnce = false
        throw new DOMException('Transaction aborted', 'AbortError')
      }
      return original(s, key)
    }
    return msg.clientMsgId
  }

  it(
    'a failed Delete leaves the message failed and visible, and a retried Delete stays gone after a reload',
    async () => {
      const id = await failedWithAbortingDelete('discard this too')
      await expect(client.discardMessage(id)).rejects.toThrow()
      // Not reported as done: the row is still there and still failed, so the owner can try again.
      expect(client.store.getState().messages.general?.some((m) => m.id === id)).toBe(true)
      expect(client.meta.getState().failed[id]).toBe('retry')
      expect(await rows()).toHaveLength(1)
      await client.discardMessage(id)
      expect(client.store.getState().messages.general?.some((m) => m.id === id) ?? false).toBe(false)
      await reopen()
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
      expect(
        client.store.getState().messages.general?.some((m) => m.id === id || m.text === 'discard this too'),
      ).toBeFalsy()
      expect(client.meta.getState().failed[id]).toBeUndefined()
      expect(await rows()).toHaveLength(0)
      expect(fromApp('message').map((f) => f.raw.text)).not.toContain('discard this too')
    },
    t(40000),
  )
})
