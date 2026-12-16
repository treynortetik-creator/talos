// @vitest-environment node
// #1768: the Mac's history pages can hold rows with no relay seq, in their place in the page. Drawn as unsent local rows
// they sat under every newer message, so the thread's bottom (and ↓ / Jump to latest) was a message from days ago.
import { type MessageT, newId } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { orderTimelineRows } from '../src/features/threads/Timeline.tsx'
import { placeCached, placePage } from '../src/lib/historyPlace.ts'
import { SNAPSHOT } from '../src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'

let relay: FakeRelay
let bridge: FakeBridge
let client: SocketClient

beforeEach(async () => {
  relay = await new FakeRelay().start()
  bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey, features: [] }).connect()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  await waitFor(() => client.store.getState().presence.bridge_online, 4000, 'bridge online')
})
afterEach(async () => {
  client.close()
  await bridge.close()
  await relay.stop()
})

const row = (text: string, seq?: number, author: MessageT['author'] = 'agent'): MessageT => ({
  id: newId('m'),
  thread_id: 'general',
  author,
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  ...(seq !== undefined ? { seq } : {}),
  created_at: new Date(Date.UTC(2026, 11, 11) + (seq ?? 0) * 1000).toISOString(),
})

const load = async (messages: MessageT[], beforeSeq?: number) => {
  const done = client.loadHistory('general', beforeSeq)
  const req = await bridge.expectFrame(
    'history.request',
    (f) => (f as { before_seq?: number }).before_seq === beforeSeq,
    { direction: 'in' },
  )
  bridge.send(
    mkFrame('history.page', { request_id: req.request_id, thread_id: 'general', messages, has_more: false }) as never,
  )
  await done
}
const shown = () => orderTimelineRows(client.store.getState().messages.general ?? [], []).map((r) => r.message?.text)

describe('history rows with no seq (#1768)', () => {
  it('stay where the page put them, so the newest message stays at the bottom', async () => {
    await load([row('newer 1', 100), row('newer 2', 101), row('newest', 102)])
    await load([row('first ever', undefined, 'owner'), row('old reply', 50), row('old owner', undefined, 'owner')], 100)
    expect(shown()).toEqual(['first ever', 'old reply', 'old owner', 'newer 1', 'newer 2', 'newest'])
    // the store's own order too: the cache keeps the END of this list, so the newest rows must be there
    expect(client.store.getState().messages.general?.at(-1)?.text).toBe('newest')
  })

  it('go with the rest of the history when the relay resets below them', async () => {
    await load([row('first ever', undefined, 'owner'), row('old', 50), row('newest', 102)])
    relay.sendToApps(mkFrame('catchup.reset', { min_seq: 100 }))
    await waitFor(() => client.store.getState().lastSeq === 99, 2000, 'reset')
    expect(shown()).toEqual(['newest'])
  })
})

describe('a cache written before rows had a place (#1768)', () => {
  it('places history rows by time and leaves unsent ones at the bottom', () => {
    const old = row('old owner', undefined, 'owner')
    const queued = { ...row('queued', undefined, 'owner'), created_at: old.created_at }
    const list = [row('before', 0), row('newest', 102), old, queued]
    expect(placeCached(list, new Set([queued.id])).map((m) => m.text)).toEqual([
      'before',
      'old owner',
      'newest',
      'queued',
    ])
  })
})

describe('a page whose first numbered row was cut off (#1768)', () => {
  it('keeps its leading rows next to the page, not at the top of the thread', () => {
    const [lead] = placePage([row('lead'), row('numbered', 80)])
    expect((lead as { placeSeq?: number }).placeSeq).toBe(79)
  })
})

describe('starting from a cache written before rows had a place (#1768)', () => {
  it('opens with the newest message at the bottom', async () => {
    const storage = createMemoryStorage()
    const list = [row('before', 1), row('newest', 102), row('old owner', undefined, 'owner')]
    list[2] = { ...(list[2] as MessageT), created_at: (list[0] as MessageT).created_at }
    await storage.put('cache', SNAPSHOT, { messages: { general: list } })
    const later = createSocketClient({ storage, wsUrl: `${relay.wsBase}/ws`, isOnline: () => false })
    await later.start()
    expect(later.store.getState().messages.general?.map((m) => m.text)).toEqual(['before', 'old owner', 'newest'])
    later.close()
  })
})
