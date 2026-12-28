import { AgentConfig } from '@talos-app/protocol'
import ready from '@talos-app/protocol/fixtures/frames/ready.json'
import { expect, it, vi } from 'vitest'
import { serverDrafts } from '../../src/features/native/serverDrafts.ts'
import { createSocketClient, type OutboxEntry } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

it('moves waiting words and a draft once, keeping the name of a missing thread', async () => {
  const storage = createMemoryStorage()
  const config = AgentConfig.parse(ready.agent_config)
  for (const order of [2, 1]) {
    const attachments = order === 2 ? [{ name: 'lake.jpg', media_id: 'hidden' }] : []
    const bytes = JSON.stringify({ device_id: 'd', text: String(order), attachments })
    const id = String(3 - order)
    await storage.put('outbox', id, { id, clientMsgId: id, bytes, kind: 'message', threadId: 'general', order })
  }
  await storage.put('drafts', 'general', 'draft')
  const client = createSocketClient({ storage, isOnline: () => false })
  await client.start()
  client.store.setState({ deviceId: 'd', threads: config.threads, config, connection: 'online', readySeq: 1 })
  const send = vi.spyOn(client, 'sendMessage')
  const page = serverDrafts(client, storage, () => true)
  const queue = async () => (await storage.all<OutboxEntry>('outbox')).map((e) => (e.held ? e.id : null))
  await page.read('')
  expect(await queue()).toEqual([null, null])
  const data = JSON.parse(await page.read('move'))
  const text = '1\n\n2\n\ndraft'
  expect(data).toEqual({ rows: [{ id: 'general', name: 'General', text }], photos: 1, files: 0 })
  expect(await queue()).toEqual(['1', '2'])
  expect(await page.moved('move')).toBe(true)
  expect(await queue()).toEqual(['1'])
  data.rows.push({ id: 'gone', name: 'Trip', text: 'last' })
  const raw = JSON.stringify({ id: 'move', rows: data.rows })
  expect([await page.restore(raw), await page.restore(raw)]).toEqual([true, true])
  expect(await storage.get('drafts', 'general')).toBe(`${text}\n\nTrip\nlast`)
  expect(send).not.toHaveBeenCalled()
  client.close()
})
