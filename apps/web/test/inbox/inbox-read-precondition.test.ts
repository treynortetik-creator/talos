// @vitest-environment node
// Opening an item marks it read, but only while it is still new: a slow tab's late read must not reopen what another tab finished.
import { type InboxItemT, newId } from '@talos-app/protocol'
import { FakeRelay, mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'

let relay: FakeRelay
let client: SocketClient
let storage: ReturnType<typeof createMemoryStorage>
let online: boolean
let item: InboxItemT
/** What the relay's list route answers. */
let listed: InboxItemT[]
let seq: number

const open = async () => {
  client = createSocketClient({
    storage,
    wsUrl: `${relay.wsBase}/ws`,
    backoff: { baseMs: 20, maxMs: 40 },
    isOnline: () => online,
    fetchImpl: (async () =>
      Response.json({ items: listed, counts: { priority: listed.length, other: 0 } })) as unknown as typeof fetch,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
}
const isOnline = () => waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
const stored = () => ({ seq: ++seq, received_at: new Date().toISOString() })
const row = () => client.store.getState().inbox.find((i) => i.id === item.id)
const sent = () =>
  relay.frames.filter((f) => f.direction === 'from_app' && f.raw.type === 'inbox.update').map((f) => f.raw)
const showItem = async () => {
  relay.sendToApps({ ...mkFrame('inbox.item', { item }), relay: stored() })
  await waitFor(() => row() !== undefined, 2000, 'item')
}
/** What the inbox screen sends when an unread item is opened. */
const readOnOpen = () => client.updateInbox(item.id, { state: 'read', ifState: 'new' })

beforeEach(async () => {
  relay = await new FakeRelay().start()
  storage = createMemoryStorage()
  online = true
  listed = []
  seq = 0
  item = {
    id: `e_${newId('m').slice(2)}`,
    source: 'generic',
    connection: 'cn_aaaaaaaaaaaaaaaaaaaaaa',
    kind: 'generic.note',
    title: 'A',
    summary: 's',
    actor: {},
    ts: new Date().toISOString(),
    thread: 'inbox',
    work: false,
    priority: 'high',
    state: 'new',
  }
  await open()
  await isOnline()
})
afterEach(async () => {
  client.close()
  await relay.stop()
})

describe('a change that waits on the state of the item', () => {
  it('sends if_state with a read on open, and none with a plain change', async () => {
    await showItem()
    await readOnOpen()
    await waitFor(() => sent().length === 1, 2000, 'read sent')
    expect(sent()[0]).toMatchObject({ state: 'read', if_state: 'new' })
    await client.updateInbox(item.id, { state: 'read' })
    await waitFor(() => sent().length === 2, 2000, 'restore sent')
    expect(sent()[1]).not.toHaveProperty('if_state')
  })

  it('still waits on that state when it is sent after the app was closed and opened again', async () => {
    await showItem()
    relay.holdInboxAnswers = true
    await readOnOpen()
    await waitFor(() => sent().length === 1, 2000, 'read sent')
    client.close()
    relay.dropInboxAnswerSockets()
    await open()
    await waitFor(() => sent().length === 2, 4000, 'read sent again')
    expect(sent()[1]).toMatchObject({ state: 'read', if_state: 'new' })
  })

  it('does not put the item back to read on reconnect once Done arrived from elsewhere', async () => {
    await showItem()
    relay.holdInboxAnswers = true
    await readOnOpen()
    await waitFor(() => sent().length === 1, 2000, 'read sent')
    relay.sendToApps({ ...mkFrame('inbox.update', { event_id: item.id, state: 'done' }), relay: stored() })
    await waitFor(() => row()?.state === 'done', 2000, 'done')
    // the socket drops: the queued read goes out again, and the reconnect puts queued changes back on their rows
    relay.dropInboxAnswerSockets()
    await waitFor(() => sent().length === 2, 4000, 'read sent again')
    await isOnline()
    expect(row()?.state).toBe('done')
  })

  it.each([
    ['snoozed', 'snoozed'],
    ['new', 'read'],
  ] as const)('a list that says %s shows %s while the read is unanswered', async (relayHolds, shown) => {
    await showItem()
    relay.holdInboxAnswers = true
    await readOnOpen()
    await waitFor(() => relay.heldInboxAnswerCount === 1, 2000, 'read held')
    const wake = relayHolds === 'snoozed' ? { snooze_until: '2099-01-01T08:00:00.000Z' } : {}
    listed = [{ ...item, state: relayHolds, ...wake }]
    await client.api.inbox('priority')
    expect(row()).toMatchObject({ state: shown, ...wake })
  })

  it('opening an item after an Undo the relay has not heard does not lose the Undo', async () => {
    // The relay holds Done. The Undo to unread goes out on a socket that dies before the relay handles it.
    relay.holdInboxAnswers = true
    await showItem()
    await client.updateInbox(item.id, { state: 'new' })
    await waitFor(() => relay.heldInboxAnswerCount === 1, 2000, 'undo held')
    await readOnOpen()
    await waitFor(() => relay.heldInboxAnswerCount === 2, 2000, 'read held')
    relay.dropInboxAnswerSockets()
    // Only the newest change is sent again. It must carry the Undo too: waiting on "new" the relay would skip it.
    await waitFor(() => sent().length === 3, 4000, 'sent again')
    expect(sent()[2]).toMatchObject({ state: 'read' })
    expect(sent()[2]).not.toHaveProperty('if_state')
  })
})
