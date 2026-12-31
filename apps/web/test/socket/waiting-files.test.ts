// @vitest-environment node
import { verifyOwnerFrame } from '@talos-app/protocol'
import { expect, it, onTestFinished } from 'vitest'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { keepFile } from '../../src/lib/waitingFiles.ts'
import { scriptedSockets } from '../helpers/scripted-socket.ts'

const cases = ['resume', 'evicted', 'wrong hash', 'old relay', 'offline', 'discard', 'sign out']
it.each(cases)('retry after photo six fails: %s', async (mode) => {
  const storage = createMemoryStorage()
  const phone = createSocketClient({ storage, isOnline: () => false })
  const key = await phone.ensureDevice()
  const photos = await Promise.all(
    Array.from({ length: 6 }, (_, i) => {
      const file = new File([String(i)], `${i}.jpg`, { type: 'image/jpeg' })
      return keepFile(storage, file.name, file, 0, new AbortController().signal)
    }),
  )
  const attachments = photos.map((p) => p.ref)
  const waitingFiles = Object.fromEntries(photos.map((p) => [p.ref.media_id, p.file]))
  const ids = Object.keys(waitingFiles)
  const { clientMsgId } = await phone.sendMessage({ threadId: 'general', text: 'first', attachments, waitingFiles })
  await phone.sendMessage({ threadId: 'general', text: 'next' })
  await phone.sendMessage({ threadId: 'other', text: 'independent' })
  const rig = scriptedSockets()
  const sent = () => rig.sent('message').map((f) => f.text)
  const heads: string[] = [],
    uploads: string[] = []
  const client = createSocketClient({
    storage,
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: rig.Impl,
    isOnline: () => true,
    fetchImpl: async (url, init) => {
      if (init?.method === 'HEAD') {
        const id = String(url).split('?')[0].split('/').pop() ?? ''
        heads.push(id)
        if (mode === 'discard') await phone.discardMessage(clientMsgId)
        if (mode === 'sign out') client.close()
        if (mode === 'offline') throw new TypeError()
        if (mode === 'old relay') return new Response(null, { headers: { 'Content-Length': '1' } })
        if (id === ids[0] && ['evicted', 'discard'].includes(mode)) return new Response(null, { status: 410 })
        const ref = attachments[id === ids[0] && mode === 'wrong hash' ? 1 : ids.indexOf(id)]
        return new Response(null, { headers: { ETag: `"${ref.sha256}"`, 'Content-Length': String(ref.size) } })
      }
      const id = new Headers(init?.headers).get('X-Talos-Upload-Id') ?? ''
      if (uploads.push(id) === 6) throw new TypeError()
      return Response.json({ ...attachments[ids.indexOf(id)], name: 'stored.jpg' })
    },
  })
  onTestFinished(() => {
    client.close()
    phone.close()
  })
  await client.start({ pinned: false })
  await expect.poll(() => client.store.getState().connection).toBe('online')
  expect(client.store.getState().waitingFiles?.[clientMsgId]).toEqual(waitingFiles)
  expect(uploads).toEqual([])
  client.setPinned(true)
  await expect.poll(sent).toEqual(['independent'])
  expect(heads).toEqual([])
  expect(uploads).toEqual(ids)
  client.retryMessage(clientMsgId)
  if (mode === 'sign out') {
    await expect.poll(() => client.outboxSize()).toBe(0)
    expect(uploads).toEqual(ids)
    await client.start({ pinned: true })
  }
  if (mode === 'discard') {
    await expect.poll(sent).toEqual(['independent', 'next'])
    expect(heads).toEqual([ids[0]])
    return expect(uploads).toEqual(ids)
  }
  const order = ['independent', 'first', 'next']
  if (mode === 'sign out') order.push('independent')
  await expect.poll(sent).toEqual(order)
  expect(heads).toEqual(ids.slice(0, mode === 'sign out' ? 1 : 5))
  const retry = ['evicted', 'wrong hash'].includes(mode) ? [ids[0], ids[5]] : ids
  expect(uploads.slice(6)).toEqual(mode === 'resume' ? [ids[5]] : retry)
  const first = rig.sent('message')[1]
  expect(first.attachments).toEqual(attachments.map((a) => ({ ...a, name: 'stored.jpg' })))
  expect(await verifyOwnerFrame(first, key.publicJwk)).toBe(true)
})

it('a file the server never takes asks for another one, also after a reload, and is not sent again', async () => {
  const storage = createMemoryStorage()
  const phone = createSocketClient({ storage, isOnline: () => false })
  await phone.ensureDevice()
  const { ref, file } = await keepFile(storage, 'x.heic', new File(['x'], 'x.heic'), 0, new AbortController().signal)
  const waitingFiles = { [ref.media_id]: file }
  const sent = await phone.sendMessage({ threadId: 'general', text: 'look', attachments: [ref], waitingFiles })
  phone.close()
  let uploads = 0
  const fetchImpl = async () => new Response(null, { status: ++uploads && 415 })
  for (let start = 0; start < 2; start++) {
    const WebSocketImpl = scriptedSockets().Impl
    const wsUrl = 'ws://scripted.invalid/ws'
    const client = createSocketClient({ storage, wsUrl, WebSocketImpl, isOnline: () => true, fetchImpl })
    await client.start({ pinned: true })
    await expect.poll(() => client.store.getState().connection).toBe('online')
    await expect.poll(() => client.meta.getState().failed[sent.clientMsgId]).toBe('replace')
    client.close()
  }
  expect(uploads).toBe(1)
})
