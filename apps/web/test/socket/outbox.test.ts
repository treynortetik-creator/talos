// @vitest-environment node
import { newId, RUN_MAX_AGE_MS, verifyOwnerFrame } from '@talos-app/protocol'
import { mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runText } from '../../src/features/threads/runBlock.ts'
import { deleteDeviceKey } from '../../src/lib/deviceKey.ts'
import { createSocketClient, type OutboxEntry, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../../src/lib/storage.ts'

import { scriptedSockets } from '../helpers/scripted-socket.ts'

vi.setConfig({ testTimeout: t(60_000) })

describe('outbox', () => {
  async function setup(pinned: boolean) {
    const rig = scriptedSockets()
    const storage = createMemoryStorage()
    const client = createSocketClient({
      storage,
      WebSocketImpl: rig.Impl,
      wsUrl: 'ws://scripted.invalid/ws',
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => true,
    })
    await client.ensureDevice()
    await client.start({ pinned })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    return { client, storage, rig }
  }
  describe('outbox failed state', () => {
    it('a Run that failed keeps its intent and the block it is for through a retry: the same signed bytes go out again', async () => {
      // (A Run is never signed again by the age rule: one older than a day is refused first, long before the 6 days at which
      // other frames are signed again. What a retry sends is the saved signed frame, so the block it names cannot change.)
      const { client, storage, rig } = await setup(false)
      try {
        const block = { message_id: newId('m'), index: 2 }
        const text = 'Run exactly this:\n\n```sh\necho hi\n```'
        const res = await client.sendMessage({ threadId: 'general', text, intent: 'run', runBlock: block })
        const [entry] = await storage.all<OutboxEntry>('outbox')
        if (!entry) throw new Error('no entry')
        expect(JSON.parse(entry.bytes)).toMatchObject({ intent: 'run', run_block: block })
        rig.push(mkFrame('error', { ref: entry.id, code: 'internal', message: 'x' }))
        await waitFor(() => client.meta.getState().failed[res.clientMsgId] === 'retry', 2000, 'failed')
        client.setPinned(true)
        client.retryMessage(res.clientMsgId)
        await waitFor(() => rig.sent('message').length === 1, 2000, 'resent')
        const sent = rig.sent('message')[0]
        expect(JSON.stringify(sent)).toBe(entry.bytes)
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
      const { client, storage, rig } = await setup(true)
      try {
        const res = await client.sendMessage({ threadId: 'general', text: 'pin me' })
        const [entry] = await storage.all<OutboxEntry>('outbox')
        if (!entry) throw new Error('no entry')
        rig.push(mkFrame('error', { ref: entry.id, code: 'device_not_pinned', message: 'x' }))

        expect(client.store.getState().devicePinned).toBe(false)
        expect(client.meta.getState().failed[res.clientMsgId]).toBeUndefined()
        expect(client.outboxSize()).toBe(1)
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
  const backoff = { baseMs: 20, maxMs: 40 }
  const make = () => createSocketClient({ storage, wsUrl: 'ws://nowhere.invalid/ws', backoff, isOnline: () => false })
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
  let rig: ReturnType<typeof scriptedSockets>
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
      WebSocketImpl: rig.Impl,
      wsUrl: 'ws://scripted.invalid/ws',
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
    rig = scriptedSockets()
  })
  afterEach(async () => {
    client.close()
  })
  const sent = () => rig.sent('message').map((f) => f.text)
  const send = (text: string) => client.sendMessage({ threadId: 'general', text })
  const gate = () => {
    let open!: () => void
    const wait = new Promise<void>((r) => {
      open = r
    })
    return { wait, open }
  }
  it('keeps a later message back from a flush that runs while the earlier one is still being saved', async () => {
    await start()
    const slow = gate()
    beforePut = async (text) => {
      if (text === 'first') await slow.wait
    }
    const a = send('first')
    const b = send('second')
    await waitFor(() => client.outboxSize() === 1, 3000, 'second save')
    client.setPinned(true) // flushes whatever is queued

    expect(sent()).toEqual([])
    slow.open()
    await Promise.all([a, b])
    await waitFor(() => sent().length === 2, 4000, 'both sent')
    expect(sent()).toEqual(['first', 'second'])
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
  let rig: ReturnType<typeof scriptedSockets>

  let storage: Storage
  let skew = 0
  let online = false
  let client: SocketClient
  const make = () =>
    createSocketClient({
      storage,
      WebSocketImpl: rig.Impl,
      wsUrl: 'ws://scripted.invalid/ws',
      backoff: { baseMs: 20, maxMs: 40 },
      isOnline: () => online,
      now: () => Date.now() + skew,
    })
  beforeEach(async () => {
    rig = scriptedSockets()
    storage = createMemoryStorage()
    skew = 0
    online = false
    client = make()
    await client.ensureDevice()
    await client.start({ pinned: true })
  })
  afterEach(async () => {
    client.close()
  })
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
      expect(rig.sent('message')).toEqual([])
    })
    it('the same words with no Run intent are only text: a day old, they are still sent', async () => {
      skew = -(DAY + HOUR)
      await client.sendMessage({ threadId: 'general', text: RUN })
      skew = 0
      await reopen()
      await waitFor(() => rig.sent('message').length === 1, 3000, 'sent')
      expect(rig.sent('message')[0]?.text).toBe(RUN)
      expect(Object.values(client.meta.getState().failed)).toEqual([])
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
    it.each([{ sha256: OTHER_SHA }, { size: BODY.length + 1 }])('refuses mismatched %o', async (change) => {
      const u = upload(change)
      await expect(u.p).rejects.toThrow(/different file/)
      u.close()
    })
  })
})
