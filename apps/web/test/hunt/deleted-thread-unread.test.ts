// @vitest-environment node
// The app drops a deleted thread's unread when the Mac's config says it is deleted, live and on the next connect, so the app
// icon's number (badgeCount over the store) never counts messages no screen can clear.
import { badgeCount, newId } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ready from '../../../../packages/protocol/fixtures/frames/ready.json'
import { filtersFor, searchCached } from '../../src/features/search/logic.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { type FakeWs, resetFakeSockets, FakeWs as Ws } from '../helpers/fake-ws.ts'

let client: SocketClient
let ws: FakeWs
const AT = '2026-10-31T12:00:00.000Z'
const st = () => client.store.getState()
const badge = () => badgeCount({ cards: [], unread: st().unread, threads: st().threads }, 0)
const cfg = ready.agent_config
const old = { ...cfg.threads[0], id: 'old', name: 'Old', archived: true }
let rev = cfg.rev
const configFrame = (threads: unknown[], deleted_threads: string[]) => {
  rev++
  return { config: { ...cfg, threads, deleted_threads, rev }, rev }
}
let seq = 9000
const reply = (thread_id: string) => {
  seq++
  ws.deliver('reply', {
    message: {
      id: newId('m'),
      thread_id,
      author: 'agent',
      kind: 'text',
      text: 'words',
      format: 'markdown',
      attachments: [],
      via: 'app',
      created_at: AT,
    },
    relay: { seq, received_at: AT },
  })
}
const readyWith = (over: Record<string, unknown>) =>
  ws.onmessage?.({ data: JSON.stringify({ ...ready, unread: {}, open_cards: [], ...over }) })

beforeEach(async () => {
  resetFakeSockets()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://relay.test/ws',
    WebSocketImpl: Ws as unknown as typeof WebSocket,
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  ws = Ws.all.at(-1) as FakeWs
  ws.open()
  readyWith({})
})
afterEach(() => client.close())

it('a config that deletes a thread drops its unread, and a late reply there does not bring it back', () => {
  ws.deliver('config.sync', configFrame([...cfg.threads, old], []))
  reply('old')
  reply('general')
  reply('unlisted')
  expect(st().unread).toEqual({ old: 1, general: 1, unlisted: 1 })
  ws.deliver('config.sync', configFrame(cfg.threads, ['old']))
  expect(st().unread).toEqual({ general: 1, unlisted: 1 })
  reply('old')
  expect(st().unread).toEqual({ general: 1, unlisted: 1 })
  expect(badge()).toBe(2)
})

it('a `ready` whose counts still have the deleted thread is taken without it', () => {
  readyWith({ agent_config: configFrame(cfg.threads, ['old']).config, unread: { old: 3, general: 2 } })
  expect(st().unread).toEqual({ general: 2 })
})

it('an older config replayed by catch-up does not take away a listed thread`s unread', () => {
  readyWith({
    agent_config: configFrame([...cfg.threads, old], []).config,
    threads: [...cfg.threads, old],
    unread: { old: 2 },
  })
  const relay = { seq: ++seq, received_at: AT }
  const past = { ...mkFrame('config.sync', configFrame(cfg.threads, ['old'])), relay }
  ws.deliver('catchup.batch', { from_seq: seq, to_seq: seq, frames: [past], more: false })
  expect(st().lastSeq).toBe(seq) // the replay was taken
  expect(st().config?.deleted_threads).toEqual([]) // and `ready`'s newer config stays
  expect(st().unread).toEqual({ old: 2 })
})

it('search on this device no longer finds a deleted thread`s messages, live or after it was off during the delete', async () => {
  const found = () => {
    const all = filtersFor({ threadId: '', from: 'any', hasFile: false, range: 'any' }, 0)
    return searchCached(st().messages, 'words', all, 'newest').map((h) => h.thread_id)
  }
  const archived = { ...old, id: 'archived', name: 'Archived' }
  ws.deliver('config.sync', configFrame([...cfg.threads, old, archived], []))
  for (const id of ['old', 'general', 'archived']) reply(id)
  expect(found().sort()).toEqual(['archived', 'general', 'old'])
  const saved = st().messages
  const gone = configFrame([...cfg.threads, archived], ['old'])
  ws.deliver('config.sync', gone)
  reply('old')
  expect(found().sort()).toEqual(['archived', 'general'])

  // a device that was off holds the old copy, and hears of the delete from `ready`
  client.close()
  const storage = createMemoryStorage()
  await storage.put('cache', 'snapshot', { messages: saved, threads: [...cfg.threads, old, archived], config: cfg })
  client = createSocketClient({
    storage,
    wsUrl: 'ws://relay.test/ws',
    WebSocketImpl: Ws as unknown as typeof WebSocket,
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  expect(found()).toContain('old')
  ws = Ws.all.at(-1) as FakeWs
  ws.open()
  readyWith({ agent_config: gone.config, threads: gone.config.threads })
  expect(found().sort()).toEqual(['archived', 'general'])
  await vi.waitFor(async () => {
    const snap = await storage.get<{ messages: object }>('cache', 'snapshot')
    expect(Object.keys(snap?.messages ?? {}).sort()).toEqual(['archived', 'general'])
  })
})
