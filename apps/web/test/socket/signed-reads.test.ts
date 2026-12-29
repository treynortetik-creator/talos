// @vitest-environment node
import { type MessageT, newId, newUlid, verifyOwnerFrame } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

import { scriptedSockets } from '../helpers/scripted-socket.ts'

let rig: ReturnType<typeof scriptedSockets>
let client: SocketClient
async function start(pinned = true, now = Date.now) {
  rig = scriptedSockets({ server_seq: 0 })
  client = createSocketClient({
    storage: createMemoryStorage(),
    WebSocketImpl: rig.Impl,
    wsUrl: 'ws://scripted.invalid/ws',
    isOnline: () => true,
    now,
  })
  const key = await client.ensureDevice()
  await client.start({ pinned })
  expect(client.store.getState().connection).toBe('online')
  return key
}
afterEach(() => {
  client?.close()
  vi.restoreAllMocks()
})

async function sent(type: string) {
  await waitFor(() => rig.sent(type).length > 0, 3000, type)
  return rig.sent(type)[0]!
}

it('a file request waits for pinning and carries the device signature', async () => {
  const key = await start(false)
  const media_id = newId('md')
  client.fetchMedia(media_id)
  await new Promise((r) => setTimeout(r, 50)) // a request is signed first: one that went out too early would be here by now
  expect(rig.sent('media.fetch')).toEqual([])
  client.setPinned(true)
  const raw = await sent('media.fetch')
  expect(raw).toMatchObject({ media_id, device_id: key.deviceId })
  expect(await verifyOwnerFrame(raw, key.publicJwk)).toBe(true)
})

it('a media request signed across sign-out never leaves in the next session', async () => {
  await start()
  const gate = Promise.withResolvers<void>()
  const sign = crypto.subtle.sign.bind(crypto.subtle)
  const pending = vi.spyOn(crypto.subtle, 'sign').mockImplementationOnce(async (...args: Parameters<typeof sign>) => {
    await gate.promise
    return sign(...args)
  })
  client.fetchMedia(newId('md'))
  await vi.waitFor(() => expect(pending).toHaveBeenCalled())
  client.close()
  await client.ensureDevice()
  await client.start({ pinned: true })
  gate.resolve()
  await pending.mock.results[0]?.value
  // Let the signature reach the socket client before checking the new session.
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(rig.sent('media.fetch')).toEqual([])
})

it.each([6 * 60_000, 30 * 86_400_000])('corrects a slow phone by at most one hour (skew %i ms)', async (skew) => {
  const phone = Date.now() - skew
  const key = await start(true, () => phone)
  void client.loadHistory('general', 5).catch(() => {})
  const raw = await sent('history.request')
  expect(await verifyOwnerFrame(raw, key.publicJwk)).toBe(true)
  expect(Math.abs(Date.parse(String(raw.ts)) - phone - Math.min(skew, 3600_000))).toBeLessThan(10000)
})

const msg = (thread: string, text: string): MessageT => ({
  id: newId('m'),
  thread_id: thread,
  author: 'agent',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: new Date().toISOString(),
  seq: 5,
})

it('history accepts only requested rows for the requested thread', async () => {
  await start()
  const real = msg('general', 'original')
  rig.push(mkFrame('reply', { message: real }))
  const page = (request_id: unknown, thread_id: string, messages: MessageT[]) =>
    rig.push(mkFrame('history.page', { request_id, thread_id, messages, has_more: false }))
  page(newUlid(), 'general', [
    { ...real, text: 'forged' },
    { ...msg('general', 'fake'), author: 'owner' },
  ])
  expect(client.store.getState().messages.general?.map((m) => m.text)).toEqual(['original'])
  const loaded = client.loadHistory('general', 5)
  const { request_id } = await sent('history.request')
  const stray = msg('work', 'stray')
  page(request_id, 'work', [stray])
  page(request_id, 'general', [{ ...msg('general', 'older'), seq: 4 }, stray])
  await loaded
  expect(client.store.getState().messages.general?.map((m) => m.text)).toEqual(['older', 'original'])
  expect(client.store.getState().messages.work ?? []).toEqual([])
})

const appRequest = () => ({
  type: 'app.request',
  thread_id: 'general',
  view_id: `av_${newUlid()}`,
  request_id: `ar_${newUlid()}`,
  method: 'tools/call',
  tool_name: 'read_note',
  arguments: { id: 'n1' },
  user_gesture: true,
})

it('app requests are signed and wait for the relay ack', async () => {
  const key = await start()
  let resolved = false
  const done = client.sendAppRequest!(appRequest()).then(() => {
    resolved = true
  })
  const raw = await sent('app.request')
  expect(raw).toMatchObject({ tool_name: 'read_note', user_gesture: true, device_id: key.deviceId })
  expect(await verifyOwnerFrame(raw, key.publicJwk)).toBe(true)
  expect(resolved).toBe(false)
  rig.push(mkFrame('ack', { ref: raw.id }))
  await done
})

it('an unpinned device cannot send or queue app requests', async () => {
  await start(false)
  await expect(client.sendAppRequest!(appRequest())).rejects.toMatchObject({ code: 'device_not_pinned' })
  expect(rig.sent('app.request')).toEqual([])
  expect(client.outboxSize()).toBe(0)
})

it.each(['view', 'shell'] as const)('signs %s terminal commands for the requested session', async (tier) => {
  const key = await start()
  const term = client.term!
  const id = `tm_${newUlid()}`
  const opened = term.open({
    termId: id,
    cols: 80,
    rows: 24,
    ...(tier === 'view' ? { target: 'main', tier } : { tier }),
  })
  const signed = async (type: string) => {
    const frame = await sent(type)
    expect(frame).toMatchObject({ term_id: id, device_id: key.deviceId })
    expect(await verifyOwnerFrame(frame, key.publicJwk)).toBe(true)
    return frame
  }
  const req = await signed('term.open')
  expect(req.tier).toBe(tier)
  if (tier === 'view') expect(req.target).toBe('main')
  else expect(req).not.toHaveProperty('target')
  rig.push(mkFrame('term.opened', { term_id: id, tier, cols: 80, rows: 24, idle_s: 600, max_s: 3600 }))
  await opened
  if (tier === 'shell') {
    void term.resize(id, 100, 30).catch(() => {}) // settles after 5 s of silence; the frame itself is awaited below
    expect(await signed('term.resize')).toMatchObject({ cols: 100, rows: 30 })
  } else {
    term.ack(id, 4096)
    expect(await sent('term.ack')).not.toHaveProperty('osig')
    void term.resume(id, 123).catch(() => {}) // settles after 5 s of silence; the frame itself is awaited below
    expect((await signed('term.resume')).from).toBe(123)
  }
  void term.close(id).catch(() => {}) // settles after 5 s of silence; the frame itself is awaited below
  await signed('term.close')
})
