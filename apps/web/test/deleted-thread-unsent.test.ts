// @vitest-environment node
// A message that stays in this device's queue as failed, in a thread deleted meanwhile (#2302): its row and its "tap to retry"
// are on no screen, so the default thread says so with the words, once, whatever made the send fail.
import { newId, RUN_MAX_AGE_MS, type ThreadT } from '@talos-app/protocol'
import { FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_SIGNED_FRAME_BYTES } from '../src/lib/socket-constants.ts'
import { createSocketClient, type OutboxEntry, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

vi.setConfig({ testTimeout: t(60_000) }) // several relaunches, each with its own waits
const DAY = RUN_MAX_AGE_MS
const WORDS = 'pnpm deploy staging'
let relay: FakeRelay
let storage: Storage
let client: SocketClient
let skew = 0
let online = false

const make = () =>
  createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => online,
    now: () => Date.now() + skew,
  })

beforeEach(async () => {
  relay = await new FakeRelay().start()
  storage = createMemoryStorage()
  skew = 0
  online = false
  const general = relay.config.threads.find((x) => x.id === 'general') as ThreadT
  relay.config = { ...relay.config, threads: [general, { ...general, id: 'trip', name: 'Trip', order: 9 }] }
  client = make()
  await client.ensureDevice()
  await client.start({ pinned: true })
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

const without = () => ({ ...relay.config, threads: relay.config.threads.filter((x) => x.id !== 'trip') })
const deleteTrip = () => {
  relay.config = without()
}
async function reopen() {
  client.close()
  online = true
  client = make()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 8000, 'online')
}
const send = (text = WORDS) => client.sendMessage({ threadId: 'trip', text })
const run = () =>
  client.sendMessage({ threadId: 'trip', text: WORDS, intent: 'run', runBlock: { message_id: newId('m'), index: 0 } })
const lines = (thread: string) =>
  (client.store.getState().messages[thread] ?? []).filter((m) => m.author === 'system').map((m) => m.text)
const failed = (id: string) => waitFor(() => client.meta.getState().failed[id] !== undefined, 8000, 'failed')
/** What the client was sent before this has been handled: it takes frames in order. */
async function settled() {
  const seen: unknown[] = []
  const off = client.onFrame('error', (f) => seen.push(f))
  relay.sendToApps(mkFrame('error', { code: 'rate_limited', message: 'marker' }))
  await waitFor(() => seen.length > 0, 4000, 'marker')
  off()
}
/** Tells the client that the relay refused the message it holds. */
async function refuse(code: string) {
  const [e] = await storage.all<OutboxEntry>('outbox')
  // the fake relay stores what it gets, and that row clears a failure: let it land first
  const row = () => client.store.getState().messages.trip?.find((m) => m.id === e?.clientMsgId)
  await waitFor(() => row()?.receipt !== undefined, 4000, 'stored row')
  relay.sendToApps(mkFrame('error', { ref: String(e?.id), code, message: 'no' }))
}
const expectTold = (what: RegExp) => {
  expect(lines('general')).toHaveLength(1)
  expect(lines('general')[0]).toMatch(what)
  expect(lines('general')[0]).toMatch(new RegExp(`no longer there.*${WORDS}$`, 's'))
  expect(lines('general')[0]).not.toMatch(/\btap\b/i)
  expect(lines('trip')).toEqual([])
}

describe('a Run that waited over a day', () => {
  it('never sent: the line has the words, and is still one line after another open', async () => {
    skew = -2 * DAY
    const { clientMsgId } = await run()
    skew = 0
    deleteTrip()
    await reopen()
    await failed(clientMsgId)
    expectTold(/^A Run waited more than a day and was not sent\./)
    await waitFor(() => client.outboxSize() === 0, 4000, 'out of the queue')
    await reopen()
    await settled()
    expectTold(/^A Run waited more than a day and was not sent\./)
  })
  it('the line cannot be saved: the Run stays queued, so its words are not lost', async () => {
    skew = -2 * DAY
    const { clientMsgId } = await run()
    client.close()
    skew = 0
    const put = storage.put.bind(storage)
    storage.put = async (store, key, value) => {
      if (store === 'cache') throw new Error('disk full')
      return put(store, key, value)
    }
    deleteTrip()
    await reopen()
    await failed(clientMsgId)
    await settled()
    expect(await storage.all('outbox')).toHaveLength(1)
    storage.put = put
    await reopen()
    await waitFor(() => lines('general').length > 0, 4000, 'told again')
    await waitFor(() => client.outboxSize() === 0, 4000, 'saved and out of the queue')
    expectTold(/^A Run waited more than a day and was not sent\./)
  })
  it('perhaps delivered: the line says it may already have run', async () => {
    relay.swallowAcks = true
    await reopen()
    const { clientMsgId } = await run()
    expect(client.outboxSize()).toBe(1)
    deleteTrip()
    skew = 2 * DAY
    await reopen()
    await failed(clientMsgId)
    expectTold(/may already have run\./)
  })
})

describe('a send that fails with the thread gone', () => {
  it.each(['internal', 'bad_frame', 'too_large', 'rate_limited', 'stale', 'sig_invalid'])(
    'the relay refuses it (%s)',
    async (code) => {
      relay.swallowAcks = true
      const { clientMsgId } = await send()
      deleteTrip()
      await reopen()
      await refuse(code)
      await failed(clientMsgId)
      expectTold(
        code === 'sig_invalid' ? /failed its security check and was not sent/ : /was refused \(\w+\) and not sent/,
      )
      expect(client.outboxSize()).toBe(1) // the signed frame is kept
    },
  )
  it('device_not_pinned is no failure: it still goes out after the pin, so nothing is said', async () => {
    relay.swallowAcks = true
    await send()
    deleteTrip()
    await reopen()
    await refuse('device_not_pinned')
    await settled()
    expect(lines('general')).toEqual([])
  })
  it('it is over the frame limit', async () => {
    const { clientMsgId } = await send()
    const [e] = await storage.all<OutboxEntry>('outbox')
    const bytes = JSON.stringify({ ...JSON.parse(String(e?.bytes)), pad: 'x'.repeat(MAX_SIGNED_FRAME_BYTES) })
    await storage.put('outbox', String(e?.id), { ...e, bytes })
    deleteTrip()
    await reopen()
    await failed(clientMsgId)
    expectTold(/^A message was not sent\./)
  })
  it('the device cannot save it before the send', async () => {
    const { clientMsgId } = await send()
    client.close()
    const put = storage.put.bind(storage)
    storage.put = async (store, key, value) => {
      if (store === 'outbox') throw new Error('disk full')
      return put(store, key, value)
    }
    deleteTrip()
    await reopen()
    await failed(clientMsgId)
    expectTold(/^A message was not sent\./)
  })
})

describe('a message that had failed before its thread was deleted', () => {
  async function failedInTrip() {
    relay.swallowAcks = true
    await reopen()
    const { clientMsgId } = await send()
    await refuse('internal')
    await failed(clientMsgId)
    expect(lines('general')).toEqual([]) // the thread is there: its row says it
    return clientMsgId
  }
  it('deleted while this device was closed: told at the next open, and once over three', async () => {
    await failedInTrip()
    deleteTrip()
    for (let i = 0; i < 3; i++) {
      await reopen()
      await waitFor(() => lines('general').length > 0, 4000, 'told')
      await settled()
      expectTold(/may already have been delivered/)
    }
  })
  it('deleted while this device is online: told at once', async () => {
    await failedInTrip()
    relay.sendToApps(mkFrame('config.sync', { rev: relay.config.rev + 1, config: without() }))
    await waitFor(() => lines('general').length > 0, 4000, 'told')
    expectTold(/may already have been delivered/)
  })
  it('archived is not deleted: nothing is said elsewhere', async () => {
    await failedInTrip()
    relay.config = {
      ...relay.config,
      threads: relay.config.threads.map((x) => (x.id === 'trip' ? { ...x, archived: true } : x)),
    }
    await reopen()
    await settled()
    expect(lines('general')).toEqual([])
  })
})

it('a saved thread list from before the thread was made does not make it "gone" at the next open', async () => {
  relay.swallowAcks = true
  await reopen()
  const { clientMsgId } = await send()
  await refuse('internal')
  await failed(clientMsgId)
  client.close()
  const snap = await storage.get<Record<string, unknown>>('cache', 'snapshot')
  await storage.put('cache', 'snapshot', { ...snap, threads: without().threads })
  await reopen()
  await settled()
  expect(lines('general')).toEqual([])
})
