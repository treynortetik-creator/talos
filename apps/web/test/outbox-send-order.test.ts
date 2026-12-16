// @vitest-environment node
// Messages reach the relay in the order Send was pressed, even when an earlier one is saved more slowly (#1652). A save
// that fails or never ends must not hold up the ones behind it.
import { FakeRelay, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

let relay: FakeRelay
let client: SocketClient
let beforePut: ((text: string) => Promise<void> | void) | undefined

/** Calls `beforePut` for the first save of each message (the one before it can be sent). */
function hookedStorage(): Storage {
  const inner = createMemoryStorage()
  return {
    ...inner,
    async put(store, key, value) {
      const row = value as { bytes: string; writtenAt?: number | null }
      if (store === 'outbox' && row.writtenAt === null)
        await beforePut?.((JSON.parse(row.bytes) as { text: string }).text)
      return inner.put(store, key, value)
    },
  }
}

async function start(saveOrderCapMs?: number) {
  client = createSocketClient({
    storage: hookedStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    saveOrderCapMs,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
}

beforeEach(async () => {
  beforePut = undefined
  relay = await new FakeRelay().start()
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

const sent = () =>
  relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message').map((f) => f.raw.text)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const send = (text: string) => client.sendMessage({ threadId: 'general', text })
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  return { wait, open }
}

it('sends in the order Send was pressed when an earlier save is slower', async () => {
  await start()
  beforePut = async (text) => {
    if (text === 'first') await sleep(50)
    if (text === 'second') await sleep(20)
  }
  const all = await Promise.all([send('first'), send('second'), send('third')])
  await waitFor(() => sent().length === 3, 4000, 'all sent')
  expect(sent()).toEqual(['first', 'second', 'third'])
  expect(all.map((r) => r.state)).toEqual(['sent', 'sent', 'sent'])
})

it('keeps a later message back from a flush that runs while the earlier one is still being saved', async () => {
  await start()
  const slow = gate()
  beforePut = async (text) => {
    if (text === 'first') await slow.wait
  }
  const a = send('first')
  const b = send('second')
  await sleep(50)
  client.setPinned(true) // flushes whatever is queued
  await sleep(50)
  expect(sent()).toEqual([])
  slow.open()
  await Promise.all([a, b])
  await waitFor(() => sent().length === 2, 4000, 'both sent')
  expect(sent()).toEqual(['first', 'second'])
})

it('sends the later message when the earlier save fails', async () => {
  await start()
  beforePut = async (text) => {
    if (text !== 'first') return
    await sleep(30)
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError')
  }
  const a = send('first')
  const b = send('second')
  await expect(a).rejects.toThrow()
  expect((await b).state).toBe('sent')
  await waitFor(() => sent().length === 1, 4000, 'sent')
  expect(sent()).toEqual(['second'])
})

it('stops waiting for a save that never ends, and sends that one when it does', async () => {
  await start(100)
  const stuck = gate()
  beforePut = async (text) => {
    if (text === 'first') await stuck.wait
  }
  const a = send('first')
  expect((await send('second')).state).toBe('sent')
  expect((await send('third')).state).toBe('sent')
  await waitFor(() => sent().length === 2, 4000, 'later ones sent')
  expect(sent()).toEqual(['second', 'third'])
  stuck.open()
  await a
  await waitFor(() => sent().length === 3, 4000, 'late one sent')
  expect(sent()).toEqual(['second', 'third', 'first'])
})
