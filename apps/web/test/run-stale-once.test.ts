// @vitest-environment node
// A Run the owner tapped while offline is not sent if it waited more than a day: the tap approved a script for that
// moment. The age is read from the signed frame itself (its first signing time), so no state is kept for it.
import { newId, RUN_MAX_AGE_MS } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runText } from '../src/features/threads/runBlock.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

const DAY = RUN_MAX_AGE_MS
let relay: FakeRelay
let bridge: FakeBridge
let storage: Storage
let skew = 0
let online = false
let client: SocketClient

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
  client = make()
  const key = await client.ensureDevice()
  bridge = await new FakeBridge({
    relayWs: relay.wsBase,
    key: relay.bridgeKey,
    now: () => Date.now() + skew,
    pinnedDevices: { [key.deviceId]: key.publicJwk },
  }).connect()
  await client.start({ pinned: true })
})
afterEach(async () => {
  client.close()
  await bridge.close()
  await relay.stop()
})

const fromApp = (type: string) => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === type)
const RUN = runText('echo hi\n', 'sh') as string
const tap = (text = RUN) =>
  client.sendMessage({ threadId: 'general', text, intent: 'run', runBlock: { message_id: newId('m'), index: 0 } })

async function reopen() {
  client.close()
  online = true
  client = make()
  await client.start({ pinned: true })
}

describe('a Run refused for waiting over a day (#1600)', () => {
  it('is told once, keeps the notice time on a later open, and leaves the queue', async () => {
    skew = -2 * DAY
    const sent = await tap()
    skew = 0
    await reopen()
    await waitFor(() => client.meta.getState().failed[sent.clientMsgId] === 'final', 8000, 'failed')
    const note = () => (client.store.getState().messages.general ?? []).find((m) => m.author === 'system')
    const first = note()?.created_at
    expect(first).toBeDefined()
    await new Promise((r) => setTimeout(r, t(50))) // timing-ok: the notice time must move on if it were posted again
    await reopen()
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: a second flush has no event to wait for
    const notes = (client.store.getState().messages.general ?? []).filter((m) => m.author === 'system')
    expect(notes.length).toBeLessThanOrEqual(1)
    if (notes[0]) expect(notes[0].created_at).toBe(first)
    expect(fromApp('message')).toHaveLength(0)
    expect(client.outboxSize()).toBe(0) // the Run that will never go is not kept queued for ever
    expect((await storage.all('outbox')).length).toBe(0)
  })
})
