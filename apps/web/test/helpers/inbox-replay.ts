// A socket client with one Inbox item, whose link the test drops and brings back, for what a catch-up replays over a change
// that is still waiting for the relay's answer. Built on scripted-socket.ts: the test says every relay frame itself.
import { type InboxItemT, newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { scriptedSockets } from './scripted-socket.ts'
import { AT } from './socket-frames.ts'

export type Shown = { state: InboxItemT['state']; snooze_until?: string }

export async function inboxReplayRig(
  first: Shown = { state: 'new' },
  opts: { storage?: ReturnType<typeof createMemoryStorage>; fetchImpl?: typeof fetch; id?: string } = {},
) {
  let up = true
  const wire = scriptedSockets()
  const id = opts.id ?? newId('e')
  const client: SocketClient = createSocketClient({
    storage: opts.storage ?? createMemoryStorage(),
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: wire.Impl,
    backoff: { baseMs: 5, maxMs: 10 },
    isOnline: () => up,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  })
  const item = (shown: Shown): InboxItemT => ({
    id,
    source: 'generic',
    connection: 'cn_aaaaaaaaaaaaaaaaaaaaaa',
    kind: 'generic.note',
    title: 'A note',
    summary: 'Something happened',
    actor: {},
    ts: AT,
    thread: 'general',
    work: false,
    priority: 'normal',
    ...shown,
  })
  const online = (what: string) => waitFor(() => client.store.getState().connection === 'online', 4000, what)
  const stamp = (seq: number) => ({ relay: { seq, received_at: AT } })
  const lastRef = () => wire.sent('inbox.update').at(-1)?.id
  const rig = {
    wire,
    client,
    id,
    item,
    online,
    itemFrame: (shown: Shown, seq: number) => ({ ...mkFrame('inbox.item', { item: item(shown) }), ...stamp(seq) }),
    updateFrame: (fields: Record<string, unknown>, seq: number) => ({
      ...mkFrame('inbox.update', { event_id: id, ...fields }),
      ...stamp(seq),
    }),
    /** One catch-up page holding `frames`, each stamped with its own seq. */
    catchup: (...frames: Array<{ relay: { seq: number } }>) => {
      const seqs = frames.map((f) => f.relay.seq)
      wire.push(
        mkFrame('catchup.batch', { from_seq: Math.min(...seqs), to_seq: Math.max(...seqs), more: false, frames }),
      )
    },
    /** The relay takes, or refuses, the newest inbox change the client sent. */
    ack: (seq: number, ref = lastRef()) => wire.push(mkFrame('ack', { ref, seq })),
    refuse: (ref = lastRef()) =>
      wire.push(mkFrame('error', { ref, code: 'bad_frame', message: 'That inbox change did not apply.' })),
    drop: () => {
      up = false
      wire.drop()
    },
    back: async () => {
      up = true
      client.reconnect()
      await online('back')
    },
    row: (): Shown | undefined => {
      const r = client.store.getState().inbox.find((i) => i.id === id)
      return r && { state: r.state, ...(r.snooze_until ? { snooze_until: r.snooze_until } : {}) }
    },
    /** The Done view's record of the item. */
    record: () => client.store.getState().inboxStates?.[id],
  }
  await client.ensureDevice()
  await client.start({ pinned: true })
  await online('online')
  if (!opts.id) wire.push(rig.itemFrame(first, 10))
  return rig
}
