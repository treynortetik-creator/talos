// @vitest-environment node
// The inbox change queue is saved so a Done or Snooze made offline survives a closed tab. A save the storage refuses must
// not be dropped: the queue stays in memory and is saved again on the next change and on a timer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { INBOX_SAVE_RETRY_MS } from '../../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

let client: SocketClient | undefined
let inner: Storage
let failing = false
let attempts: Array<Array<[string, unknown]>> = []

beforeEach(() => {
  failing = false
  attempts = []
  inner = createMemoryStorage()
  const storage: Storage = {
    ...inner,
    async put(store, key, value) {
      if (store === 'cache' && key === 'inbox-queue') {
        attempts.push(value as Array<[string, unknown]>)
        if (failing) throw new DOMException('quota', 'QuotaExceededError')
      }
      return inner.put(store, key, value)
    },
  }
  client = createSocketClient({
    storage,
    wsUrl: 'ws://127.0.0.1:1/ws',
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => false,
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  vi.useRealTimers()
  client?.close()
  client = undefined
})

const saved = () => inner.get<Array<[string, unknown]>>('cache', 'inbox-queue')

describe('the inbox queue save', () => {
  it('a refused save is tried again on a timer, with the queue as it is by then', async () => {
    failing = true
    await client?.updateInbox('e_one', { state: 'done' })
    expect(attempts).toHaveLength(1)
    expect(await saved()).toBeUndefined()
    failing = false
    await vi.advanceTimersByTimeAsync(INBOX_SAVE_RETRY_MS)
    expect(attempts).toHaveLength(2)
    expect((await saved())?.map(([id]) => id)).toEqual(['e_one'])
    // saved: no further tries
    await vi.advanceTimersByTimeAsync(INBOX_SAVE_RETRY_MS * 3)
    expect(attempts).toHaveLength(2)
  })

  it('the next change saves both changes at once, and the timer then has nothing left to do', async () => {
    failing = true
    await client?.updateInbox('e_one', { state: 'done' })
    failing = false
    await client?.updateInbox('e_two', { state: 'done' })
    expect((await saved())?.map(([id]) => id)).toEqual(['e_one', 'e_two'])
    const n = attempts.length
    await vi.advanceTimersByTimeAsync(INBOX_SAVE_RETRY_MS * 3)
    expect(attempts).toHaveLength(n)
  })

  it('keeps trying while the storage keeps refusing, and stops once the client is closed', async () => {
    failing = true
    await client?.updateInbox('e_one', { state: 'done' })
    await vi.advanceTimersByTimeAsync(INBOX_SAVE_RETRY_MS)
    await vi.advanceTimersByTimeAsync(INBOX_SAVE_RETRY_MS)
    expect(attempts).toHaveLength(3)
    client?.close()
    await vi.advanceTimersByTimeAsync(INBOX_SAVE_RETRY_MS * 3)
    expect(attempts).toHaveLength(3)
  })
})

describe('two tabs sharing one storage', () => {
  it("each tab keeps the other tab's saved change when it saves its own", async () => {
    const shared = createMemoryStorage()
    const mk = () =>
      createSocketClient({
        storage: shared,
        wsUrl: 'ws://127.0.0.1:1/ws',
        backoff: { baseMs: 20, maxMs: 40 },
        isOnline: () => false,
      })
    const a = mk()
    const b = mk()
    await a.updateInbox('e_first', { state: 'done' })
    await b.updateInbox('e_second', { state: 'done' })
    const ids = ((await shared.get<Array<[string, unknown]>>('cache', 'inbox-queue')) ?? []).map(([id]) => id).sort()
    a.close()
    b.close()
    expect(ids).toEqual(['e_first', 'e_second'])
  })
})
