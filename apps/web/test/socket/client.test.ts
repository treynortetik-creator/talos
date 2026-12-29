// @vitest-environment node
import { type CardT, newId } from '@talos-app/protocol'
import { assertWebSentOnlyValidFrames, buildCard, FakeBridge, FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createSocketClient,
  MAX_MESSAGE_CHARS,
  type OutboxEntry,
  type SocketClient,
} from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'

// The real socket client against the testkit FakeRelay: every frame it sends parses as app->relay and every owner
// signature verifies on the raw JSON (spec 10.2 "Web contract").
describe('socketClient', () => {
  let relay: FakeRelay
  let client: SocketClient
  let storage: Storage

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    storage = createMemoryStorage()
    client = createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  async function online() {
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
  }

  describe('socketClient against FakeRelay', () => {
    it('sends only valid app frames, all owner frames verify, and empty arrays are explicit', async () => {
      await online()
      const key = await client.deviceKey()
      if (!key) throw new Error('no key')
      await client.sendMessage({ threadId: 'general', text: 'hello' })
      await client.sendMessage({ threadId: 'general', text: 'second' })
      const card: CardT = buildCard({ thread_id: 'general', risk: 'high' })
      relay.sendToApps(mkFrame('card.create', { card }))
      await waitFor(() => client.store.getState().cards.length === 1, 2000, 'card')
      await client.resolveCard(card.id, {
        action: 'kill',
        payloadHash: card.payload_hash,
      })
      // the relay acks on store; only the bridge's config.sync{applied} settles the patch (docs/THREADS.md)
      const patched = client.patchConfig({ timezone: 'UTC' })
      await waitFor(
        () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'config.patch'),
        2000,
        'patch',
      )
      const pf = relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'config.patch')
      const cfgNow = client.store.getState().config
      if (!cfgNow) throw new Error('no config')
      relay.sendToApps(
        mkFrame('config.sync', {
          config: { ...cfgNow, rev: cfgNow.rev + 1 },
          rev: cfgNow.rev + 1,
          applied: pf?.raw.id as string,
        }),
      )
      await patched
      await client.updateInbox('e_01JBF40000000000000000000A', { state: 'done' }).catch(() => {})
      client.markThreadRead('general', 1)
      await client.loadHistory('general')
      await assertWebSentOnlyValidFrames(relay, { [key.deviceId]: key.publicJwk })
      const message = relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'message')
      expect(message?.text).toContain('"attachments":[]')
    })

    it('holds owner frames while unpinned and sends the same bytes after the pin', async () => {
      await client.ensureDevice()
      await client.start({ pinned: false })
      await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
      const res = await client.sendMessage({ threadId: 'general', text: 'held' })
      expect(res.state).toBe('held_unpinned')
      expect(relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'message')).toBe(false)
      expect(client.outboxSize()).toBe(1)
      const held = await storage.all<OutboxEntry>('outbox')
      expect(held).toHaveLength(1)
      client.setPinned(true)
      await waitFor(
        () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.type === 'message'),
        2000,
        'delivery',
      )
      // The signed bytes saved while held are the bytes that reach the relay: nothing was re-signed at pin time.
      const delivered = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'message')
      expect(delivered).toHaveLength(1)
      expect(delivered[0]?.text).toBe(held[0]?.bytes)
      await waitFor(() => client.outboxSize() === 0, 2000, 'ack clears outbox')
    })

    it('reconnects with backoff after a drop and catches up from last_seq: a reply sent while away arrives', async () => {
      await online()
      const bridge = await new FakeBridge({ relayWs: relay.wsBase, key: relay.bridgeKey }).connect()
      try {
        await client.sendMessage({ threadId: 'general', text: 'one' })
        await waitFor(() => client.store.getState().lastSeq > 0, 2000, 'seq')
        const before = client.store.getState().lastSeq
        // Hold the client off the relay so the reply below is only in the relay's buffer when it comes back.
        relay.holdApps = true
        const dropped = waitFor(() => client.store.getState().connection !== 'online', 2000, 'dropped')
        relay.dropApps()
        await dropped
        bridge.reply('general', 'said while you were away')
        await waitFor(
          () =>
            relay.stored.some((f) => (f.message as { text?: string } | undefined)?.text === 'said while you were away'),
          2000,
          'reply stored',
        )
        expect(client.store.getState().connection).not.toBe('online')
        expect(
          client.store.getState().messages.general?.some((m) => m.text === 'said while you were away') ?? false,
        ).toBe(false)
        // The client tried to come back while the reply sat in the relay, and was refused.
        await waitFor(() => relay.heldOff >= 1, 6000, 'refused while away')
        relay.holdApps = false
        await waitFor(() => client.store.getState().connection === 'online', 6000, 'back')
        await waitFor(
          () => (client.store.getState().messages.general ?? []).some((m) => m.text === 'said while you were away'),
          4000,
          'the missed reply',
        )
        expect(client.store.getState().lastSeq).toBeGreaterThan(before)
        const hello = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'hello')
        expect(hello.length).toBeGreaterThanOrEqual(2)
        const lastHello = hello[hello.length - 1]?.raw as { last_seq: number } | undefined
        expect(lastHello?.last_seq).toBe(before)
      } finally {
        await bridge.close()
      }
    })
  })
})

describe('message size limits', () => {
  async function setup(storage = createMemoryStorage()) {
    const sockets = resetFakeSockets()
    const client = createSocketClient({
      storage,
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    const socket = sockets[0]!
    socket.upEmpty()
    return { client, storage, socket }
  }
  describe('frame cap is bytes, not UTF-16 units', () => {
    it('a stored frame of 100,000 CJK characters (300 KB on the wire) is failed, not sent', async () => {
      const storage = createMemoryStorage()
      const id = newId('m').replace('m_', '').padEnd(26, '0').slice(0, 26)
      const text = '漢'.repeat(100_000)
      const bytes = JSON.stringify({ v: 1, type: 'message', id, text })
      expect(bytes.length).toBeLessThan(256 * 1024) // under the cap by units...
      expect(new TextEncoder().encode(bytes).length).toBeGreaterThan(256 * 1024) // ...over it by bytes
      const entry: OutboxEntry = {
        id,
        order: 1,
        kind: 'message',
        clientMsgId: newId('m'),
        threadId: 'general',
        bytes,
      }
      await storage.put('outbox', entry.id, entry)
      const { client, socket } = await setup(storage)
      try {
        await waitFor(() => client.meta.getState().failed[entry.clientMsgId] === 'final', 2000, 'marked failed')
        expect(socket.of('message')).toEqual([])
        client.retryMessage(entry.clientMsgId) // and Retry cannot put it back on the wire
        expect(client.meta.getState().failed[entry.clientMsgId]).toBe('final')
        expect(socket.of('message')).toEqual([])
      } finally {
        client.close()
      }
    })
  })

  describe('D5 sending guards', () => {
    it('a message over 32,000 characters is refused up front: nothing stored, shown or sent', async () => {
      const { client, storage, socket } = await setup()
      try {
        await expect(
          client.sendMessage({ threadId: 'general', text: 'x'.repeat(MAX_MESSAGE_CHARS + 1) }),
        ).rejects.toMatchObject({
          code: 'too_large',
        })
        expect(client.outboxSize()).toBe(0)
        expect(await storage.all('outbox')).toHaveLength(0)
        expect(client.store.getState().messages.general ?? []).toHaveLength(0)
        expect(socket.of('message')).toEqual([])
      } finally {
        client.close()
      }
    })
  })
})

// A flush pass that runs before a new send has registered for its answer (#728): the message still goes out once, in
// order, a failed first write is still retried on its own, and the send reports what happened. Real client, fake relay.
describe('outbox flush caller', () => {
  vi.setConfig({ testTimeout: t(40_000) })

  let sockets: FakeWs[]
  let client: SocketClient
  /** Around the first save of a message, before and after the row lands in storage. */
  let afterSave: ((text: string) => Promise<void> | void) | undefined

  function hookedStorage(): Storage {
    const inner = createMemoryStorage()
    return {
      ...inner,
      async put(store, key, value) {
        if (store !== 'outbox') return inner.put(store, key, value)
        const row = value as { bytes: string; writtenAt?: number | null }
        const text = (JSON.parse(row.bytes) as { text: string }).text
        if (row.writtenAt !== null) {
          return inner.put(store, key, value)
        }
        await inner.put(store, key, value)
        await afterSave?.(text)
      },
    }
  }

  async function start(saveOrderCapMs?: number) {
    client = createSocketClient({
      storage: hookedStorage(),
      wsUrl: 'ws://fake.invalid/ws',
      WebSocketImpl: FakeWs as unknown as typeof WebSocket,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
      flushRetryMs: 30,
      saveOrderCapMs,
    })
    await client.ensureDevice()
    await client.start({ pinned: true })
    sockets[0]!.upEmpty()
  }
  beforeEach(() => {
    afterSave = undefined
    sockets = resetFakeSockets()
  })
  afterEach(() => client.close())
  const sent = () => sockets.flatMap((s) => s.of('message').map((m) => m.text))
  const send = (text: string) => client.sendMessage({ threadId: 'general', text })
  function reconnect() {
    client.reconnect()
    sockets[1]!.upEmpty()
  }

  it('a save that reports a failure after its row was read back and sent does not hand the words back', async () => {
    await start()
    const saved = Promise.withResolvers<void>()
    const answer = Promise.withResolvers<void>()
    afterSave = async () => {
      saved.resolve()
      await answer.promise
      throw new Error('the save failed late')
    }
    const res = send('new')
    await saved.promise
    reconnect()
    await waitFor(() => sent().length === 1, 4000, 'sent')
    answer.resolve()
    expect((await res).state).toBe('sent')
    expect(sent()).toEqual(['new'])
  })

  it('a save that lands but never answers does not block the queue', async () => {
    await start(100)
    const saved = Promise.withResolvers<void>()
    const never = Promise.withResolvers<void>()
    afterSave = (text) => {
      if (text === 'hung') {
        saved.resolve()
        return never.promise
      }
    }
    void send('hung').catch(() => {})
    await saved.promise
    reconnect()
    expect((await send('later')).state).toBe('sent')
    await waitFor(() => sent().length === 2, 4000, 'both sent')
    expect(sent()).toEqual(['hung', 'later'])
    never.resolve()
  })
})

// A transcript (.txt) upload hit the relay's "csrf content type" refusal because text/plain is a type an HTML form can send.
// The client now sends such a file as application/octet-stream with its real type in X-Talos-File-Type.
describe('text upload', () => {
  function rig() {
    const seen: Array<{ headers: Record<string, string>; body: unknown }> = []
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://127.0.0.1:9/ws',
      isOnline: () => false,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        seen.push({ headers: init.headers as Record<string, string>, body: init.body })
        const h = init.headers as Record<string, string>
        return Response.json({
          media_id: 'md_01J00000000000000000000000',
          kind: 'file',
          role: 'attachment',
          mime: h['X-Talos-File-Type'] ?? h['Content-Type'],
          name: decodeURIComponent(h['X-Talos-Name'] as string),
          size: (init.body as Uint8Array).length,
          sha256: h['X-Talos-Sha256'],
        })
      }) as unknown as typeof fetch,
    })
    return { client, seen }
  }

  describe('uploading a text file', () => {
    const cases: Array<[string, string, string]> = [
      ['call.txt', 'text/plain', 'text/plain'],
      ['call.md', '', 'text/markdown'],
    ]
    for (const [name, type, real] of cases)
      it(`${name} (browser type "${type}") goes as octet-stream and names ${real}`, async () => {
        const { client, seen } = rig()
        await client.uploadMedia(new Blob(['hi\n'], { type }), { name })
        const h = seen[0]?.headers as Record<string, string>
        expect(h['Content-Type']).toBe('application/octet-stream')
        expect(h['X-Talos-File-Type']).toBe(real)
        expect(h['X-Talos-CSRF']).toBe('1')
        client.close()
      })

    it('never puts a form-sendable type on the wire, whatever the file', async () => {
      const { client, seen } = rig()
      await client.uploadMedia(new Blob(['x'], { type: 'text/plain' }), { name: 'weird.bin' })
      await client.uploadMedia(new Blob(['x'], { type: 'multipart/form-data' }), { name: 'f.dat' })
      for (const s of seen) expect(s.headers['Content-Type']).toBe('application/octet-stream')
      // not a text format by name: no file-type header to claim
      expect(seen[0]?.headers['X-Talos-File-Type']).toBe('text/plain')
      expect(seen[1]?.headers['X-Talos-File-Type']).toBeUndefined()
      client.close()
    })
  })
})
