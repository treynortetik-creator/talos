// @vitest-environment node
// The app drops a deleted thread's unread when the Mac's config says it is deleted, live and on the next connect, so the app
// icon's number (badgeCount over the store) never counts messages no screen can clear.
import { badgeCount, newId } from '@talos-app/protocol'
import { mkFrame } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import ready from '../../../../packages/protocol/fixtures/frames/ready.json'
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
