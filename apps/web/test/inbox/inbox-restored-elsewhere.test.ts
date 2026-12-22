// @vitest-environment node
// An item restored from Done on another device comes back here without reopening the inbox (#1636). The update frame
// carries only the id and state, and a list refresh here has already dropped the done row, so the lists are asked again.
import { type InboxItemT, newId } from '@talos-app/protocol'
import { FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tabCounts, tabItems } from '../../src/features/inbox/logic.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

let relay: FakeRelay
let client: SocketClient
/** The relay's open rows, and every tab asked for. */
let rows: InboxItemT[]
let asked: string[]
let held: Promise<void> | null

const row = (priority: 'high' | 'low'): InboxItemT => ({
  id: newId('e'),
  source: 'generic',
  connection: 'cn_aaaaaaaaaaaaaaaaaaaaaa',
  kind: 'generic.note',
  title: 'Build finished',
  summary: 'Something happened',
  actor: {},
  ts: new Date().toISOString(),
  thread: 'inbox',
  work: false,
  priority,
  state: 'read',
})

beforeEach(async () => {
  relay = await new FakeRelay().start()
  rows = []
  asked = []
  held = null
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => true,
    fetchImpl: (async (url: unknown) => {
      const tab = new URL(String(url), 'http://x').searchParams.get('tab') ?? ''
      asked.push(tab)
      const counts = {
        priority: rows.filter((r) => r.priority !== 'low').length,
        other: rows.filter((r) => r.priority === 'low').length,
      }
      const items = rows.filter((r) => (r.priority === 'low') === (tab === 'other'))
      const body = JSON.stringify({ items, counts }) // read now, answered when released
      await held
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as typeof fetch,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

let seq = 0
const update = (event_id: string, state: 'read' | 'done') =>
  relay.sendToApps({
    ...mkFrame('inbox.update', { event_id, state }),
    relay: { seq: ++seq, received_at: new Date().toISOString() },
  })
const ids = (tab: 'priority' | 'other') => tabItems(client.store.getState().inbox, tab).map((i) => i.id)
const counts = () => tabCounts(client.store.getState().inbox, client.store.getState().inboxCountOffsets)

describe('an item restored on another device', () => {
  it.each([
    ['high', 'priority'],
    ['low', 'other'],
  ] as const)('comes back with its count (%s priority)', async (priority, tab) => {
    const item = row(priority)
    rows = [item]
    update(item.id, 'read')
    await waitFor(() => ids(tab).includes(item.id), 2000, 'item back')
    expect(counts()[tab]).toBe(1)
  })

  it('is not left listed when it is finished again while the lists are on the way', async () => {
    let open = () => {}
    held = new Promise<void>((r) => {
      open = r
    })
    const item = row('high')
    rows = [item]
    update(item.id, 'read')
    await waitFor(() => asked.length === 1, 2000, 'asked')
    rows = []
    update(item.id, 'done')
    await waitFor(() => client.store.getState().inboxStates?.[item.id] === 'done', 2000, 'done seen')
    held = null
    open()
    await waitFor(() => asked.length === 4, 2000, 'asked again')
    await waitFor(() => counts().priority === 0, 2000, 'count')
    expect(ids('priority')).toEqual([])
  })

  it('an item finished elsewhere that is not listed here asks for nothing', async () => {
    const item = row('high')
    update(item.id, 'done')
    await waitFor(() => client.store.getState().inboxStates?.[item.id] === 'done', 2000, 'done seen')
    expect(asked).toEqual([])
  })
})

describe('Other count after an unlisted item is finished or re-prioritised elsewhere', () => {
  it('Other (n) drops when another device finishes an Other item this device never listed', async () => {
    const low = row('low')
    rows = [low]
    await client.api.inbox('priority') // only Priority is loaded; Other's count comes with it
    expect(counts().other).toBe(1)
    rows = []
    update(low.id, 'done')
    await waitFor(() => client.store.getState().inboxStates?.[low.id] === 'done', 2000, 'done seen')
    await waitFor(() => counts().other === 0, 2000, 'other count')
  })

  it('counts follow a priority change of an item this device never listed', async () => {
    const low = row('low')
    rows = [low]
    await client.api.inbox('priority')
    expect(counts()).toEqual({ priority: 0, other: 1 })
    rows = [{ ...low, priority: 'high' }]
    relay.sendToApps({
      ...mkFrame('inbox.update', { event_id: low.id, priority: 'high' }),
      relay: { seq: ++seq, received_at: new Date().toISOString() },
    })
    await waitFor(() => counts().priority === 1 && counts().other === 0, 2000, 'counts moved')
  })
})
