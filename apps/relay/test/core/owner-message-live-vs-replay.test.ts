/* biome-ignore-all lint/suspicious/noExplicitAny: stored rows are untyped JSON */
// The owner's message reads the same whichever way it reaches an app: live (`message.stored`), replayed from the relay's
// buffer in a catch-up (the real web client, a device that connects later), or served as history (hub-history.ts). One signed
// frame goes in, with every optional field it can carry; the three copies must be equal.
import { type MessageT, newId } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocket as WsWebSocket } from 'ws'
import { SNAPSHOT } from '../../../web/src/lib/socket-constants.ts'
import { createSocketClient, type SocketClient } from '../../../web/src/lib/socketClient.ts'
import { createMemoryStorage } from '../../../web/src/lib/storage.ts'
import { type HistoryCtx, historyFrames } from '../../src/core/hub-history.ts'
import type { StoredFrame } from '../../src/core/store.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(90_000) }) // above the sum of its waitFor limits (5 x 15 s)
let relay: TestRelay | null = null
const clients: SocketClient[] = []
afterEach(async () => {
  for (const c of clients.splice(0)) c.close()
  await relay?.stop()
  relay = null
})

function webClient(r: TestRelay, storage = createMemoryStorage()): SocketClient {
  const headers = r.appHeaders
  class HeaderWS extends WsWebSocket {
    constructor(url: string) {
      super(url, { headers })
    }
  }
  const c = createSocketClient({
    storage,
    wsUrl: `${r.wsBase}/ws`,
    WebSocketImpl: HeaderWS as unknown as typeof WebSocket,
    isVisible: () => true,
    isOnline: () => true,
  })
  clients.push(c)
  return c
}

const file = (kind: 'image' | 'voice_note') => ({
  media_id: `md_${newId('m').slice(2)}`,
  kind,
  role: 'attachment',
  mime: kind === 'image' ? 'image/png' : 'audio/mp4',
  name: kind === 'image' ? 'photo.png' : 'note.m4a',
  size: 1200,
  sha256: 'ab'.repeat(32),
})
const ref = { kind: 'memory', root_id: 'notes', path: 'a.md', sha256: 'cd'.repeat(32) }

const CASES: [string, string, Record<string, unknown>][] = [
  ['plain text', 'a plain line', {}],
  ['a share with no note', '', { share_content: { url: 'https://example.com/page', title: 'A page' } }],
  ['a share with a note', 'worth a look', { share_content: { text: 'quoted words' } }],
  ['a reply', 'yes, that one', { reply_to: `m_${newId('m').slice(2)}` }],
  ['a file', 'here it is', { attachments: [file('image')] }],
  ['a voice note', '', { attachments: [file('voice_note')] }],
  ['memory notes', 'use these', { refs: [ref] }],
]

describe('one owner frame, three copies', () => {
  it('live, replayed by the web client and served as history are equal', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const sender = await k.connectedApp()
    const live = webClient(relay)
    await live.ensureDevice()
    await live.start({ pinned: true })
    await waitFor(() => live.store.getState().connection === 'online', 5000, 'live online')

    // The device that will replay: the relay sends a catch-up only to a device that has seen something (last_seq above 0), so
    // it takes part first, with a message of its own, and goes away with its render cache saved.
    const away = createMemoryStorage()
    const first = webClient(relay, away)
    await first.ensureDevice()
    await first.start({ pinned: true })
    await waitFor(() => first.store.getState().connection === 'online', 5000, 'seed online')
    await first.sendMessage({ threadId: 'general', text: 'seed' })
    let saved = false
    await waitFor(
      () => {
        void away.get<{ lastSeq: number }>('cache', SNAPSHOT).then((c) => {
          saved = (c?.lastSeq ?? 0) > 0
        })
        return saved
      },
      5000,
      'cache saved',
    )
    first.close()

    const sent: { id: string; text: string }[] = []
    for (const [, text, extra] of CASES) {
      const f = await sender.sendMessage('general', text, extra)
      sent.push({ id: f.client_msg_id as string, text })
      await sender.expectFrame('message.stored', (x) => x.client_msg_id === f.client_msg_id, { direction: 'in' })
    }
    const rowOf = (c: SocketClient, id: string) => (c.store.getState().messages.general ?? []).find((m) => m.id === id)
    for (const s of sent) await waitFor(() => rowOf(live, s.id) !== undefined, 5000, `live row ${s.id}`)

    // a device that connects later gets the same frames from the relay's buffer, as stored `message` frames
    const late = webClient(relay, away)
    await late.ensureDevice()
    await late.start({ pinned: true })
    for (const s of sent) await waitFor(() => rowOf(late, s.id) !== undefined, 5000, `replayed row ${s.id}`)

    const ctx = { d: { store: relay.runtime.store } } as unknown as HistoryCtx
    const stored = relay.runtime.store.appEventsAfter(0, 100) as StoredFrame[]
    for (const [i, [name]] of CASES.entries()) {
      const id = (sent[i] as { id: string }).id
      const liveRow = rowOf(live, id) as MessageT
      const replayed = rowOf(late, id) as MessageT
      expect(replayed, `${name}: replay`).toEqual(liveRow)
      const frame = stored.find((f) => f.type === 'message' && f.client_msg_id === id) as StoredFrame
      const served = historyFrames.eventMessage.call(ctx, frame) as MessageT
      // a served row has a receipt only when the relay knows one
      expect({ ...served, receipt: 'sent' }, `${name}: history`).toEqual(liveRow)
    }
  })
})
