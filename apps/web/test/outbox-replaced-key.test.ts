// @vitest-environment node
// A queued message removed because the device key was replaced (#1654) takes its row out of the timeline and out of the
// saved render cache: a row that is neither queued, failed nor not_delivered is drawn as sent.
import { t } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deleteDeviceKey } from '../src/lib/deviceKey.ts'
import { createSocketClient, type SocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage, type Storage } from '../src/lib/storage.ts'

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
