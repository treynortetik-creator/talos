// @vitest-environment node
// A flush pass that runs before a new send has registered for its answer (#728): the message still goes out once, in
// order, a failed first write is still retried on its own, and the send reports what happened. Real client, fake relay.
import { FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

vi.setConfig({ testTimeout: t(40_000) })

let relay: FakeRelay
let client: SocketClient
/** Around the first save of a message, before and after the row lands in storage. */
let beforeSave: ((text: string) => Promise<void> | void) | undefined
let afterSave: ((text: string) => Promise<void> | void) | undefined
/** Runs before the mark that says a message is about to be written; a throw makes that write fail. */
let beforeMark: ((text: string) => void) | undefined

function hookedStorage(): Storage {
  const inner = createMemoryStorage()
  return {
    ...inner,
    async put(store, key, value) {
      if (store !== 'outbox') return inner.put(store, key, value)
      const row = value as { bytes: string; writtenAt?: number | null }
      const text = (JSON.parse(row.bytes) as { text: string }).text
      if (row.writtenAt !== null) {
        beforeMark?.(text)
        return inner.put(store, key, value)
      }
      await beforeSave?.(text)
      await inner.put(store, key, value)
      await afterSave?.(text)
    },
  }
}

async function start(saveOrderCapMs?: number) {
  client = createSocketClient({
    storage: hookedStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    flushRetryMs: 30,
    saveOrderCapMs,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await online()
}
const online = () => waitFor(() => client.store.getState().connection === 'online', 4000, 'online')

beforeEach(async () => {
  beforeSave = undefined
  afterSave = undefined
  beforeMark = undefined
  relay = await new FakeRelay().start()
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

const sent = () =>
  relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message').map((f) => f.raw.text)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const send = (text: string) => client.sendMessage({ threadId: 'general', text })
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((r) => {
    open = r
  })
  return { wait, open }
}
/** Starts a pass inside the push itself: the queue count is what the push publishes. */
function flushWhenQueued() {
  const stop = client.meta.subscribe((s) => {
    if (s.queuedIds.length === 0) return
    stop()
    client.setPinned(true)
  })
}
async function reconnect() {
  const before = relay.frames.filter((f) => f.raw.type === 'hello').length
  client.reconnect()
  await waitFor(() => relay.frames.filter((f) => f.raw.type === 'hello').length > before, 4000, 'a new hello')
  await online()
  await sleep(t(60)) // the new connection's pass has read the shared queue
}

/**
 * Each puts a pass between "the row can be seen" and "its send waits for a flush", then returns the send's answer. The last
 * value is that answer when the first write fails: 'sent' where the automatic retry is through before the save answers.
 */
const windows: Array<[string, () => Promise<{ state: string }>, string]> = [
  [
    'as the message joins the queue',
    async () => {
      await start()
      flushWhenQueued()
      return send('new')
    },
    'queued',
  ],
  [
    'as it joins the queue, its save having outlasted the wait for order',
    async () => {
      await start(30)
      beforeSave = () => sleep(t(90))
      flushWhenQueued()
      return send('new')
    },
    'queued',
  ],
  [
    'on a reconnect that reads the row back before its save has answered',
    async () => {
      await start()
      const answer = gate()
      afterSave = () => answer.wait
      const res = send('new')
      await sleep(20)
      await reconnect()
      await sleep(t(60)) // past flushRetryMs: a failed first write has been retried
      answer.open()
      return res
    },
    'sent',
  ],
]

describe.each(windows)('a pass that runs %s', (_name, run, afterFailure) => {
  it('sends it once, and its send reports it sent', async () => {
    const res = await run()
    expect(res.state).toBe('sent')
    await waitFor(() => client.outboxSize() === 0, 4000, 'acked')
    expect(sent()).toEqual(['new'])
  })

  it('retries a failed first write on its own, once', async () => {
    let failures = 0
    beforeMark = () => {
      if (failures++ === 0) throw new Error('the first write fails')
    }
    const res = await run()
    expect(res.state).toBe(afterFailure)
    await waitFor(() => sent().length === 1, 4000, 'retried on its own')
    expect(client.meta.getState().failed).toEqual({})
    await sleep(t(60))
    expect(sent()).toEqual(['new'])
  })
})

it.each([
  ['still waits for its ack', true],
  ['is acked and gone from the queue', false],
])('a message sent before its save answers, which %s, is reported sent and goes out once', async (_name, swallow) => {
  await start()
  const answer = gate()
  afterSave = () => answer.wait
  const res = send('new')
  await sleep(20)
  relay.swallowAcks = swallow
  await reconnect() // reads the saved row back
  await waitFor(() => sent().length === 1, 4000, 'sent')
  if (!swallow) await waitFor(() => client.outboxSize() === 0, 4000, 'acked')
  answer.open()
  expect((await res).state).toBe('sent')
  await sleep(t(60))
  expect(sent()).toEqual(['new'])
  expect(client.outboxSize()).toBe(swallow ? 1 : 0)
})

it('a save that reports a failure after its row was read back and sent does not hand the words back', async () => {
  await start()
  const answer = gate()
  afterSave = async () => {
    await answer.wait
    throw new Error('the save failed late')
  }
  const res = send('new')
  await sleep(20)
  await reconnect()
  await waitFor(() => sent().length === 1, 4000, 'sent')
  answer.open()
  expect((await res).state).toBe('sent')
  expect(sent()).toEqual(['new'])
})

it('a message whose writes keep failing before its save answers is retried once, then waits for a tap', async () => {
  await start()
  const answer = gate()
  afterSave = () => answer.wait
  let writes = 0
  beforeMark = () => {
    writes++
    throw new Error('every write fails')
  }
  const res = send('new')
  await sleep(20)
  await reconnect()
  await waitFor(() => Object.values(client.meta.getState().failed)[0] === 'retry', 4000, 'offered to the owner')
  await sleep(t(100)) // several flushRetryMs: no further try
  // the first write, the automatic retry, and the save of "held" with the row
  expect(writes).toBeLessThanOrEqual(3)
  answer.open()
  expect((await res).state).toBe('queued')
  expect(sent()).toEqual([])
})

it('Retry sends a message again on the socket that carried it when that write was refused', async () => {
  await start()
  relay.swallowAcks = true
  const res = await send('refused')
  await waitFor(() => sent().length === 1, 4000, 'sent')
  const frame = relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'message')
  relay.sendToApps(mkFrame('error', { ref: String(frame?.raw.id), code: 'internal', message: 'x' }))
  await waitFor(() => client.meta.getState().failed[res.clientMsgId] === 'retry', 4000, 'failed')
  client.retryMessage(res.clientMsgId)
  await waitFor(() => sent().length === 2, 4000, 'sent again')
  expect(client.meta.getState().failed).toEqual({})
})

it('a save that lands but never answers does not block the queue', async () => {
  await start(100)
  const never = gate()
  afterSave = (text) => (text === 'hung' ? never.wait : undefined)
  void send('hung').catch(() => {})
  await sleep(20)
  await reconnect()
  expect((await send('later')).state).toBe('sent')
  await waitFor(() => sent().length === 2, 4000, 'both sent')
  expect(sent()).toEqual(['hung', 'later'])
  never.open()
})
