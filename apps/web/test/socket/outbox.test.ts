// @vitest-environment node
import { newId, RUN_MAX_AGE_MS, verifyOwnerFrame } from '@talos-app/protocol'
import { FakeBridge, FakeRelay, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runText } from '../../src/features/threads/runBlock.ts'
import { deleteDeviceKey } from '../../src/lib/deviceKey.ts'
import {
  createSocketClient,
  MAX_UPLOAD_BYTES,
  type OutboxEntry,
  type SocketClient,
} from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'
import { countUnsent } from '../../src/lib/unsent.ts'

vi.setConfig({ testTimeout: t(60_000) })

// A server error never deletes a signed frame. It stays in the outbox with a visible failed state, and "tap to retry"
// resends the IDENTICAL bytes. Also: a bare ack does not advance lastSeq, only a stored message does.
describe('outbox failed', () => {
  let relay: FakeRelay | null = null
  afterEach(async () => {
    await relay?.stop()
    relay = null
  })

  async function setup(pinned: boolean) {
    relay = await new FakeRelay().start()
    const storage = createMemoryStorage()
    const client = createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    return { client, storage, relay }
  }

  describe('outbox failed state', () => {
    it('a terminal error marks the message failed, keeps the bytes, and retry resends them unchanged', async () => {
      const { client, storage, relay } = await setup(false)
      try {
        const res = await client.sendMessage({ threadId: 'general', text: 'keep me' })
        // handed over once more from an earlier address, under its own id: it is not there twice
        await client.sendMessage({ threadId: 'general', text: 'keep me', sameId: res.clientMsgId })
        expect(client.outboxSize()).toBe(1)
        const [entry] = await storage.all<OutboxEntry>('outbox')
        if (!entry) throw new Error('no entry')
        relay.sendToApps(mkFrame('error', { ref: entry.id, code: 'internal', message: 'x' }))
        await waitFor(() => client.meta.getState().failed[res.clientMsgId] === 'retry', 2000, 'failed')
        expect(client.outboxSize()).toBe(1)
        // retry once the device is pinned: the exact signed bytes go out again
        client.setPinned(true)
        client.retryMessage(res.clientMsgId)
        await waitFor(
          () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.id === entry.id).length >= 1,
          2000,
          'resent',
        )
        const sent = relay.frames.filter((f) => f.direction === 'from_app' && f.raw.id === entry.id)
        expect(sent.every((f) => JSON.stringify(f.raw) === entry.bytes)).toBe(true)
        expect(client.meta.getState().failed[res.clientMsgId]).toBeUndefined()
      } finally {
        client.close()
      }
    })

    it('a Run that failed keeps its intent and the block it is for through a retry: the same signed bytes go out again', async () => {
      // (A Run is never signed again by the age rule: one older than a day is refused first, long before the 6 days at which
      // other frames are signed again. What a retry sends is the saved signed frame, so the block it names cannot change.)
      const { client, storage, relay } = await setup(false)
      try {
        const block = { message_id: newId('m'), index: 2 }
        const res = await client.sendMessage({
          threadId: 'general',
          text: 'Run exactly this:\n\n```sh\necho hi\n```',
          intent: 'run',
          runBlock: block,
        })
        const [entry] = await storage.all<OutboxEntry>('outbox')
        if (!entry) throw new Error('no entry')
        expect(JSON.parse(entry.bytes)).toMatchObject({ intent: 'run', run_block: block })
        relay.sendToApps(mkFrame('error', { ref: entry.id, code: 'internal', message: 'x' }))
        await waitFor(() => client.meta.getState().failed[res.clientMsgId] === 'retry', 2000, 'failed')
        client.setPinned(true)
        client.retryMessage(res.clientMsgId)
        await waitFor(
          () => relay.frames.some((f) => f.direction === 'from_app' && f.raw.id === entry.id),
          2000,
          'resent',
        )
        const sent = relay.frames.find((f) => f.direction === 'from_app' && f.raw.id === entry.id)
        expect(sent?.raw).toMatchObject({ intent: 'run', run_block: block })
        expect(JSON.stringify(sent?.raw)).toBe(entry.bytes)
      } finally {
        client.close()
      }
    })

    it('run_where is set only with runWhere pane, and it is inside the signed bytes', async () => {
      const { client, storage } = await setup(false)
      try {
        const text = 'Run exactly this:\n\n```sh\necho hi\n```'
        const runBlock = { message_id: newId('m'), index: 0 }
        await client.sendMessage({ threadId: 'general', text, intent: 'run', runBlock })
        await client.sendMessage({ threadId: 'general', text, intent: 'run', runBlock, runWhere: 'pane' })
        const [plain, paned] = (await storage.all<OutboxEntry>('outbox')).sort(
          (a, b) => a.bytes.length - b.bytes.length,
        )
        const plainFrame = JSON.parse(plain?.bytes ?? '{}')
        const panedFrame = JSON.parse(paned?.bytes ?? '{}')
        expect(plainFrame).not.toHaveProperty('run_where')
        expect(panedFrame.run_where).toBe('pane')
        // the signature covers it: changing it breaks the signature
        const key = await client.deviceKey()
        if (!key) throw new Error('no key')
        expect(await verifyOwnerFrame(panedFrame, key.publicJwk)).toBe(true)
        expect(await verifyOwnerFrame({ ...panedFrame, run_where: undefined }, key.publicJwk)).toBe(false)
      } finally {
        client.close()
      }
    })

    it('requireLive refuses before anything is stored when the device is not pinned, and sends when it is live', async () => {
      const { client, storage } = await setup(false)
      try {
        const text = 'Run exactly this:\n\n```sh\necho hi\n```'
        const runBlock = { message_id: newId('m'), index: 0 }
        await expect(
          client.sendMessage({
            threadId: 'general',
            text,
            intent: 'run',
            runBlock,
            runWhere: 'pane',
            requireLive: true,
          }),
        ).rejects.toMatchObject({ code: 'mac_offline' })
        expect(await storage.all<OutboxEntry>('outbox')).toHaveLength(0)
        expect(client.outboxSize()).toBe(0)
        client.setPinned(true)
        const r = await client.sendMessage({ threadId: 'general', text, intent: 'run', runBlock, requireLive: true })
        expect(r.state).toBe('sent')
      } finally {
        client.close()
      }
    })

    it('device_not_pinned keeps the frame queued (not failed) and flips devicePinned off', async () => {
      const { client, storage, relay } = await setup(false)
      try {
        const res = await client.sendMessage({ threadId: 'general', text: 'pin me' })
        const [entry] = await storage.all<OutboxEntry>('outbox')
        if (!entry) throw new Error('no entry')
        relay.sendToApps(mkFrame('error', { ref: entry.id, code: 'device_not_pinned', message: 'x' }))
        await new Promise((r) => setTimeout(r, t(150)))
        expect(client.store.getState().devicePinned).toBe(false)
        expect(client.meta.getState().failed[res.clientMsgId]).toBeUndefined()
        expect(client.outboxSize()).toBe(1)
      } finally {
        client.close()
      }
    })

    it('a message.stored seq advances lastSeq, a bare ack does not', async () => {
      const { client, relay } = await setup(true)
      try {
        relay.sendToApps(mkFrame('ack', { ref: newId('m').replace('m_', '').padEnd(26, '0').slice(0, 26), seq: 999 }))
        // The client handles frames in the order they arrive, so once the stored message below has landed the ack is settled.
        relay.sendToApps(
          mkFrame('message.stored', {
            client_msg_id: newId('m'),
            message: {
              id: newId('m'),
              thread_id: 'general',
              seq: 7,
              author: 'owner',
              kind: 'text',
              text: 'from another device',
              format: 'plain',
              attachments: [],
              via: 'app',
              created_at: new Date().toISOString(),
            },
          }),
        )
        await waitFor(() => client.store.getState().lastSeq === 7, 2000, 'the stored message advanced lastSeq')
        expect(client.store.getState().lastSeq).toBeLessThan(999)
      } finally {
        client.close()
      }
    })

    // Transient and pin errors never throw the signed frame away: it stays queued in memory and in storage.
    it.each(['rate_limited', 'mac_offline'])(
      'error{ref, code:%s} does not discard a held signed frame',
      async (code) => {
        const { client, storage, relay } = await setup(false)
        try {
          const res = await client.sendMessage({ threadId: 'general', text: 'held until pinned' })
          expect(res.state).toBe('held_unpinned')
          const [entry] = await storage.all<OutboxEntry>('outbox')
          if (!entry) throw new Error('no outbox entry')
          relay.sendToApps(mkFrame('error', { ref: entry.id, code, message: 'x' }))
          // A receipt sent after the error is handled after it, so waiting for it settles the error.
          relay.sendToApps(mkFrame('receipt', { message_id: res.clientMsgId, state: 'seen' }))
          await waitFor(
            () => client.store.getState().messages.general?.find((m) => m.id === res.clientMsgId)?.receipt === 'seen',
            2000,
            'the receipt marker',
          )
          expect(client.outboxSize()).toBe(1)
          expect((await storage.all('outbox')).length).toBe(1)
        } finally {
          client.close()
        }
      },
    )

    it('refuses a file over the cap before reading it', async () => {
      const { client } = await setup(true)
      try {
        const big = {
          size: MAX_UPLOAD_BYTES + 1,
          type: 'video/mp4',
          arrayBuffer: () => Promise.reject(new Error('read')),
        }
        await expect(client.uploadMedia(big as unknown as Blob, { name: 'big.mp4' })).rejects.toMatchObject({
          code: 'too_large',
        })
      } finally {
        client.close()
      }
    })
  })
})

// A queued message removed because the device key was replaced (#1654) takes its row out of the timeline and out of the
// saved render cache: a row that is neither queued, failed nor not_delivered is drawn as sent.
describe('outbox replaced key', () => {
  let storage: Storage
  let client: SocketClient
  const make = () =>
    createSocketClient({
      storage,
      wsUrl: 'ws://nowhere.invalid/ws',
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => false,
    })
  const rows = () => client.store.getState().messages.general ?? []
  const ids = () => rows().map((m) => m.id)
  const notice = () => rows().find((m) => m.author === 'system' && /removed and not sent/.test(m.text ?? ''))

  beforeEach(async () => {
    storage = createMemoryStorage()
    client = make()
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(() => client.close())

  async function queueOne() {
    const res = await client.sendMessage({ threadId: 'general', text: 'never sent' })
    expect(res.state).toBe('queued')
    return res.clientMsgId
  }
  /** Closes the client the way an expired session does, once the render cache holds the queued row. */
  async function closeWithSavedRow(id: string) {
    await expect
      .poll(async () => JSON.stringify((await storage.get('cache', 'snapshot')) ?? null), { timeout: t(5000) })
      .toContain(id)
    client.close({ keepQueue: true })
  }

  describe('a queued message removed because the device key was replaced', () => {
    it('does not stay on screen looking sent', async () => {
      const id = await queueOne()
      await client.ensureDevice({ replace: true })
      expect(client.outboxSize()).toBe(0)
      expect(notice()).toBeDefined()
      expect(ids()).not.toContain(id)
    })

    it('does not come back from the render cache when the key was replaced before this client started', async () => {
      const id = await queueOne()
      await closeWithSavedRow(id)

      client = make()
      await client.ensureDevice({ replace: true })
      await client.start({ pinned: true })
      expect(notice()).toBeDefined()
      expect(ids()).not.toContain(id)
    })

    it('is taken out on load when its entry was signed by another key', async () => {
      const id = await queueOne()
      await closeWithSavedRow(id)
      await deleteDeviceKey(storage)

      client = make()
      await client.ensureDevice()
      await client.start({ pinned: true })
      expect(client.outboxSize()).toBe(0)
      expect(notice()).toBeDefined()
      expect(ids()).not.toContain(id)
    })
  })
})

// Messages reach the relay in the order Send was pressed, even when an earlier one is saved more slowly (#1652). A save
// that fails or never ends must not hold up the ones behind it.
describe('outbox send order', () => {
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
})

// A Run the owner tapped while offline is not sent if it waited more than a day: the tap approved a script for that
// moment. The age is read from the signed frame itself (its first signing time), so no state is kept for it.
describe('run stale queue', () => {
  const HOUR = 3600_000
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

  describe('a Run that waited in the offline queue', () => {
    it('is not sent after a day: it becomes a failed message that says why, and the Mac never gets it', async () => {
      skew = -(DAY + HOUR)
      const sent = await tap()
      skew = 0
      await reopen()
      await waitFor(() => client.store.getState().connection === 'online', 8000, 'online')
      await waitFor(() => client.meta.getState().failed[sent.clientMsgId] === 'final', 8000, 'shown as failed for good')
      expect(fromApp('message')).toHaveLength(0)
      expect(bridge.notified).toHaveLength(0)
      const said = (client.store.getState().messages.general ?? []).find((m) => m.author === 'system')
      expect(said?.text).toMatch(/Run waited more than a day and was not sent/)
      expect(said?.text).toMatch(/tap Run again/)
      expect(said?.text).not.toMatch(/Tap Run/)
    })

    it('is sent, with the bytes it was signed with, when it waited less than a day', async () => {
      skew = -(DAY - 2 * HOUR)
      await tap()
      skew = 0
      await reopen()
      await waitFor(() => bridge.notified.length === 1, 8000, 'the Mac took it')
      const key = await client.deviceKey()
      if (!key) throw new Error('no key')
      const frame = fromApp('message')[0]?.raw as Record<string, unknown>
      expect(frame.text).toBe(RUN)
      expect(frame.intent).toBe('run')
      expect((frame.run_block as { index: number }).index).toBe(0) // the block it is for went out, inside the signature
      expect(await verifyOwnerFrame(frame, key.publicJwk)).toBe(true)
    })

    it('an ordinary message that waited the same time is still sent', async () => {
      skew = -(DAY + HOUR)
      await client.sendMessage({ threadId: 'general', text: 'still wanted' })
      skew = 0
      await reopen()
      await waitFor(() => bridge.notified.length === 1, 8000, 'the Mac took it')
    })

    it('the same words with no Run intent are only text: a day old, they are still sent', async () => {
      skew = -(DAY + HOUR)
      await client.sendMessage({ threadId: 'general', text: RUN })
      skew = 0
      await reopen()
      await waitFor(() => bridge.notified.length === 1, 8000, 'the Mac took it')
      expect(Object.values(client.meta.getState().failed)).toEqual([])
    })

    it('a Run that was written to a socket and never acked, then waited a day, says it may already have run', async () => {
      relay.swallowAcks = true // the Mac got it; the ack never came back
      online = true
      await reopen()
      const sent = await tap()
      await waitFor(() => bridge.notified.length === 1, 8000, 'the Mac has it')
      expect(client.outboxSize()).toBe(1)
      relay.swallowAcks = false
      client.close()
      skew = DAY + HOUR
      client = make()
      await client.start({ pinned: true })
      await waitFor(() => client.meta.getState().failed[sent.clientMsgId] === 'final', 8000, 'failed for good')
      const said = (client.store.getState().messages.general ?? []).find((m) => m.author === 'system')
      expect(said?.text).toMatch(/may already have run/)
      expect(said?.text).not.toMatch(/was not sent/)
      expect(said?.text).not.toMatch(/Tap Run/)
      expect(fromApp('message')).toHaveLength(1) // not written a second time
    })

    it('stays refused after a reload: the age comes from the saved signed frame', async () => {
      skew = -(DAY + HOUR)
      const sent = await tap()
      client.close()
      skew = 0
      client = make() // offline, a new page load
      await client.start({ pinned: true })
      await reopen()
      await waitFor(() => client.meta.getState().failed[sent.clientMsgId] === 'final', 8000, 'failed again')
      expect(fromApp('message')).toHaveLength(0)
    })
  })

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
})

// Voice input was archived on 2026-11-19 (tag archive/voice-2026-11-19, docs/archived/voice.md). A device that still holds a
// queued voice note, a live-call question or a recording waiting to upload from an older build never sends them: on load they
// are removed, with one line saying so, and an ordinary queued message is left alone.
describe('voice archive outbox', () => {
  const NOTE = 'An unsent voice note was removed (voice notes are off)'

  let relay: FakeRelay
  let storage: Storage
  let online = false
  let client: SocketClient
  const make = () =>
    createSocketClient({
      storage,
      wsUrl: `${relay.wsBase}/ws`,
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => online,
    })
  const owned = () => relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type !== 'hello')
  const notes = (c: SocketClient) =>
    Object.values(c.store.getState().messages)
      .flat()
      .filter((m) => m.author === 'system' && m.text === NOTE)

  beforeEach(async () => {
    relay = await new FakeRelay().start()
    storage = createMemoryStorage()
    online = false
    client = make()
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(async () => {
    client.close()
    await relay.stop()
  })

  /** What an older build left on the device: a voice note and a live-call question in the outbox, and a recording to upload. */
  async function leaveVoiceBehind() {
    const frame = (kind: string, id: string) => ({
      id,
      order: 50,
      kind,
      clientMsgId: `m_${id}`,
      threadId: 'general',
      bytes: JSON.stringify({ v: 1, type: kind, id, ts: new Date().toISOString() }),
      writtenAt: null,
    })
    await storage.put('outbox', 'fr_note', frame('voice_note', 'fr_note'))
    await storage.put('outbox', 'fr_ask', frame('voice.ask', 'fr_ask'))
    await storage.put('blobs', 'm_blob', {
      clientMsgId: 'm_blob',
      threadId: 'general',
      mime: 'audio/webm',
      name: 'v.webm',
      blob: new Blob(['abc'], { type: 'audio/webm' }),
      order: 51,
    })
  }

  describe('voice entries left in the queue by an older build', () => {
    it('are dropped on load, never sent, and one line says so; a queued message stays and is sent', async () => {
      await client.sendMessage({ threadId: 'general', text: 'still here' })
      client.close()
      await leaveVoiceBehind()

      client = make()
      await client.start({ pinned: true })
      expect((await storage.all('outbox')).map((e) => (e as { kind: string }).kind)).toEqual(['message'])
      expect((await storage.all('blobs')).length).toBe(0)
      expect(client.outboxSize()).toBe(1)
      expect(notes(client)).toHaveLength(1)

      online = true
      client.close()
      client = make()
      await client.start({ pinned: true })
      await waitFor(() => client.outboxSize() === 0, 8000, 'the message went')
      expect(owned().map((f) => f.raw.type)).toEqual(['message'])
      expect(notes(client)).toHaveLength(0) // said once: nothing left to remove the next time
    })

    it('a queued live-call question alone is dropped without a note (it never was an unsent note)', async () => {
      client.close()
      await storage.put('outbox', 'fr_ask', {
        id: 'fr_ask',
        order: 1,
        kind: 'voice.ask',
        clientMsgId: 'dl_1',
        threadId: 'general',
        bytes: '{}',
        writtenAt: null,
      })
      client = make()
      await client.start({ pinned: true })
      expect((await storage.all('outbox')).length).toBe(0)
      expect(notes(client)).toHaveLength(0)
    })

    it('a leftover voice note or voice.ask is not counted as unsent (it will be removed, not sent)', async () => {
      const fresh = createMemoryStorage()
      await fresh.put('outbox', 'fr_note', { kind: 'voice_note', clientMsgId: 'm_note' })
      await fresh.put('outbox', 'fr_ask', { kind: 'voice.ask' })
      await fresh.put('outbox', 'fr_msg', { kind: 'message', clientMsgId: 'm_msg' })
      const n = await countUnsent(fresh)
      expect(n.sendable + n.other).toBe(1)
    })
  })
})

// The relay's answer to an upload carries the hash and size that get signed into the attachment. A relay that answers
// with another file's hash or size must be refused, or it could swap the file under a valid signature.
describe('upload hash check', () => {
  const BODY = 'hello world'
  const REAL_SHA = 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9' // sha256 of "hello world"
  const OTHER_SHA = 'a'.repeat(64)

  function ref(over: Record<string, unknown>) {
    return {
      media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T426',
      kind: 'file',
      role: 'attachment',
      mime: 'text/plain',
      name: 'a.txt',
      size: BODY.length,
      sha256: REAL_SHA,
      ...over,
    }
  }
  function upload(over: Record<string, unknown>) {
    const client = createSocketClient({
      storage: createMemoryStorage(),
      wsUrl: 'ws://127.0.0.1:9/ws',
      isOnline: () => false,
      fetchImpl: (async () => Response.json(ref(over))) as typeof fetch,
    })
    const p = client.uploadMedia(new Blob([BODY], { type: 'text/plain' }), { name: 'a.txt' })
    return { p, close: () => client.close() }
  }

  describe('the relay answer to an upload', () => {
    it('passes when hash and size match what was sent', async () => {
      const u = upload({})
      await expect(u.p).resolves.toMatchObject({ sha256: REAL_SHA, size: BODY.length })
      u.close()
    })
    it('is refused when the hash differs', async () => {
      const u = upload({ sha256: OTHER_SHA })
      await expect(u.p).rejects.toThrow(/different file/)
      u.close()
    })
    it('is refused when the size differs', async () => {
      const u = upload({ size: BODY.length + 1 })
      await expect(u.p).rejects.toThrow(/different file/)
      u.close()
    })
  })
})
