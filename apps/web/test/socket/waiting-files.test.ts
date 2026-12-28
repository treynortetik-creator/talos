// @vitest-environment node
import { verifyOwnerFrame } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { createSocketCtx } from '../../src/lib/socket-ctx.ts'
import { createOutboxEnqueue } from '../../src/lib/socket-outbox-enqueue.ts'
import { createOutboxFlush } from '../../src/lib/socket-outbox-flush.ts'
import { createOutboxQueue } from '../../src/lib/socket-outbox-queue.ts'
import { createOutboxSend } from '../../src/lib/socket-outbox-send.ts'
import { createSocketState } from '../../src/lib/socket-state.ts'
import { createSocketUpload } from '../../src/lib/socket-upload.ts'
import { createSocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { keepFile } from '../../src/lib/waitingFiles.ts'

it('restores a file and keeps later texts in order without delaying other threads', async () => {
  const storage = createMemoryStorage()
  const phone = createSocketClient({ storage, isOnline: () => false })
  const key = await phone.ensureDevice()
  const file = new File(['list'], 'list.txt')
  const { ref } = await keepFile(storage, 'draft', file, 0, new AbortController().signal)
  const waitingFiles = { [ref.media_id]: file }
  const queued = await phone.sendMessage({ threadId: 'general', text: 'first', attachments: [ref], waitingFiles })
  await phone.sendMessage({ threadId: 'general', text: 'next' })
  await phone.sendMessage({ threadId: 'other', text: 'independent' })
  phone.close({ keepQueue: true })
  const sent: string[] = [],
    uploads: string[] = []
  const c = createSocketCtx({
    storage,
    isOnline: () => true,
    fetchImpl: async (_, init) => {
      uploads.push(new Headers(init?.headers).get('X-Talos-Upload-Id') ?? '')
      if (uploads.length === 1) throw new TypeError()
      return Response.json({ ...ref, mime: 'text/plain' })
    },
  })
  createSocketState(c)
  createOutboxQueue(c)
  createOutboxEnqueue(c)
  createOutboxSend(c)
  createOutboxFlush(c)
  createSocketUpload(c)
  c.key = key
  c.canSend = () => true
  c.noteOwnerSend = () => {}
  c.ws = { send: (s: string) => sent.push(s) } as unknown as WebSocket
  await c.loadOutbox(key.deviceId)
  expect(c.store.getState().waitingFiles?.[queued.clientMsgId]).toEqual(waitingFiles)
  await c.flushOutbox()
  expect(uploads).toEqual([])
  c.set(() => ({ devicePinned: true }))
  await c.flushOutbox()
  expect(sent.map((s) => JSON.parse(s).text)).toEqual(['independent'])
  if (c.flushRetryTimer) clearTimeout(c.flushRetryTimer)
  await c.flushOutbox()
  expect(uploads).toEqual([ref.media_id, ref.media_id])
  expect(sent.map((s) => JSON.parse(s).text)).toEqual(['independent', 'first', 'next'])
  const first = JSON.parse(sent[1] ?? '{}')
  expect(first.attachments).toEqual([{ ...ref, mime: 'text/plain' }])
  expect(await verifyOwnerFrame(first, key.publicJwk)).toBe(true)
  for (const e of c.outbox) await c.dropFromOutbox(e.id)
  if (c.saveTimer) clearTimeout(c.saveTimer)
})
