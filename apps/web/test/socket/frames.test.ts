// @vitest-environment node
import { type MessageT, newId, newUlid, refusedMessageNote, refusedMessageNoteId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { noteOpen, takeLanded, useLiveReply } from '../../src/features/threads/liveReply.ts'
import { useQuietLines } from '../../src/features/threads/quietLines.ts'
import { createSocketClient, type SocketClient } from '../../src/lib/socketClient.ts'
import { createSocketWaiting } from '../../src/lib/socketWaiting.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { FakeWs, resetFakeSockets } from '../helpers/fake-ws.ts'
import { AT, STAMP } from '../helpers/socket-frames.ts'

let client: SocketClient
let socket: FakeWs
beforeEach(async () => {
  const sockets = resetFakeSockets()
  useLiveReply.getState().clear()
  useQuietLines.getState().clear()
  client = createSocketClient({
    storage: createMemoryStorage(),
    wsUrl: 'ws://fake.invalid/ws',
    WebSocketImpl: FakeWs as unknown as typeof WebSocket,
    isOnline: () => true,
  })
  await client.ensureDevice()
  await client.start({ pinned: true })
  socket = sockets[0]!
  socket.upEmpty()
})
afterEach(() => client.close())

// Exercise the real client parser without a listening relay.
const deliver = (frame: unknown) => socket.onmessage?.({ data: JSON.stringify(frame) })
const agentRow = (id: string, text: string) => ({
  id,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at: AT,
})
describe('socket frames cards', () => {
  const inboxItem = (id: string) => ({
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
    state: 'new',
  })

  describe('cards frames', () => {
    it('a live inbox.item is listed and counted unread once, and inbox.update changes it', async () => {
      const id = newId('e')
      deliver(mkFrame('inbox.item', { item: inboxItem(id), ...STAMP(2) }))
      await waitFor(() => client.store.getState().inbox.length === 1, 2000, 'item')
      expect(client.store.getState().unread.general).toBe(1)
      deliver(mkFrame('inbox.item', { item: inboxItem(id), ...STAMP(3) })) // the same item again: not new
      deliver(mkFrame('inbox.update', { event_id: id, state: 'done', priority: 'high', ...STAMP(4) }))
      await waitFor(() => client.store.getState().inbox[0]?.state === 'done', 2000, 'updated')
      const s = client.store.getState()
      expect(s.inbox).toHaveLength(1)
      expect(s.inbox[0]?.priority).toBe('high')
      expect(s.unread.general).toBe(1)
    })
  })
})

// The catch-up family (src/lib/socket-frames-catchup.ts): ready, batches, the reset and the summary still move the store and lastSeq the way they did inside createSocketClient.
describe('socket frames catchup', () => {
  const row = (id: string, seq: number) => ({ ...agentRow(id, id), seq })

  describe('catch-up frames', () => {
    it('ready says what waits for a pairing: a row it names waits, also one that comes later; one it no longer names does not', async () => {
      const ready = (waiting?: string[]) =>
        deliver(
          mkFrame('ready', {
            session_id: 'sess_catchup',
            policy: { max_frame_bytes: 262144, ping_ms: 25000 },
            server_seq: 40,
            presence: { bridge_online: true, last_seen: AT, queue_depth: 2 },
            ...(waiting ? { waiting } : {}),
          }),
        )
      const [held, later] = [newId('m'), newId('m')]
      const receipt = (id: string) => client.store.getState().messages.general?.find((m) => m.id === id)?.receipt
      const stored = (id: string, seq: number) =>
        deliver(mkFrame('message.stored', { client_msg_id: id, message: { ...row(id, seq), author: 'owner' } }))
      stored(held, 1)
      await waitFor(() => receipt(held) === 'sent', 2000, 'sent')
      ready([held, later])
      await waitFor(() => receipt(held) === 'waiting', 2000, 'waiting')
      stored(later, 2)
      await waitFor(() => receipt(later) !== undefined, 2000, 'the later row')
      expect(receipt(later)).toBe('waiting')
      ready([later])
      await waitFor(() => receipt(held) === 'sent', 2000, 'settled while away')
      expect(receipt(later)).toBe('waiting')
      ready()
      await waitFor(() => receipt(later) === 'sent', 2000, 'none waits')
    })

    it('catchup.reset of a restored relay goes back to its floor, and a replay cut off is asked for again', async () => {
      deliver(mkFrame('reply', { message: row(newId('m'), 900), ...STAMP(900) }))
      await waitFor(() => client.store.getState().lastSeq === 900, 2000, 'ahead at 900')
      // the relay came back from a backup with nothing below seq 1 to offer and a lower max: it resyncs the device (hub-history.ts sendCatchup, `since > maxSeq`)
      deliver(mkFrame('catchup.reset', { min_seq: 1 }))
      await waitFor(() => client.store.getState().lastSeq === 0, 2000, 'reset to the relay floor')
      socket.ready() // the link dropped before the first page: this connection asks for it
      expect(socket.of('catchup.request')).toMatchObject([{ since_seq: 0 }])
    })
  })
})

// The chat family (src/lib/socket-frames-chat.ts): a frame of each kind still reaches the store the way it did when the handlers lived inside createSocketClient.
describe('socket frames chat', () => {
  describe('chat frames', () => {
    it('a transcript fills in the voice note it names, and a not_delivered receipt marks the row', async () => {
      const id = newId('m')
      deliver(mkFrame('reply', { message: { ...agentRow(id, 'x'), author: 'owner', kind: 'voice_note' }, ...STAMP(3) }))
      await waitFor(() => client.store.getState().messages.general?.length === 1, 2000, 'row')
      deliver(mkFrame('transcript', { message_id: id, text: 'said this', engine: 'test', status: 'done', ...STAMP(4) }))
      deliver(mkFrame('receipt', { message_id: id, state: 'not_delivered' }))
      await waitFor(() => client.store.getState().messages.general?.[0]?.receipt === 'not_delivered', 2000, 'receipt')
      const row = client.store.getState().messages.general?.[0]
      expect(row?.transcript).toEqual({ text: 'said this', engine: 'test', status: 'done' })
      expect(client.store.getState().lastSeq).toBe(4)
    })

    it('a refused message the Mac takes later (its phone was paired again) stays delivered when its stored copy comes back', async () => {
      const id = newId('m')
      const stored = () =>
        deliver(
          mkFrame('message.stored', {
            client_msg_id: id,
            message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 },
          }),
        )
      const receipt = () => client.store.getState().messages.general?.[0]?.receipt
      deliver(mkFrame('receipt', { message_id: id, state: 'not_delivered' }))
      stored()
      await waitFor(() => receipt() === 'not_delivered', 2000, 'not delivered')
      deliver(mkFrame('receipt', { message_id: id, state: 'delivered' }))
      await waitFor(() => receipt() === 'delivered', 2000, 'delivered')
      const replay = Promise.withResolvers<void>()
      client.onFrame('message.stored', () => replay.resolve())
      stored()
      await replay.promise
      expect(receipt()).toBe('delivered')
    })
  })
})

// The delivery family (src/lib/socket-frames-delivery.ts): the device pin, acks and errors still act on the client.
describe('socket frames delivery', () => {
  describe('delivery frames', () => {
    it('device.pinned for this device sets the pin, and one for another device is ignored', async () => {
      const mine = client.store.getState().deviceId as string
      expect(client.store.getState().devicePinned).toBe(true)
      deliver(mkFrame('device.pinned', { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', ok: false }))
      expect(client.store.getState().devicePinned).toBe(true)
      deliver(mkFrame('device.pinned', { device_id: mine, ok: false }))
      await waitFor(() => client.store.getState().devicePinned === false, 2000, 'unpinned')
      deliver(mkFrame('device.pinned', { device_id: mine, ok: true }))
      await waitFor(() => client.store.getState().devicePinned === true, 2000, 'pinned')
    })

    describe('a message the Mac refuses after the relay acked it', () => {
      const rows = () => client.store.getState().messages.general ?? []
      const systemRows = () => rows().filter((m) => m.author === 'system')

      /** Sends one message and waits until the relay has acked it, so the app no longer holds its signed frame. */
      async function ackedMessage() {
        await client.sendMessage({ threadId: 'general', text: 'Draft the release notes' })
        const frame = socket.of('message')[0]
        socket.deliver('ack', { ref: frame?.id })
        await waitFor(() => rows().some((m) => m.author === 'owner' && m.receipt === 'sent'), 2000, 'sent')
        await waitFor(() => client.meta.getState().queuedIds.length === 0, 2000, 'acked and out of the queue')
        return { frameId: String(frame?.id), msgId: String(frame?.client_msg_id) }
      }

      it('its thread was deleted meanwhile: the note is in the default thread and holds the words, even with the rows gone', async () => {
        const { frameId } = await ackedMessage()
        const { threads } = client.store.getState()
        const home = {
          ...(threads.find((t) => t.id === 'general') as (typeof threads)[number]),
          id: 'home',
          name: 'Home',
        }
        client.store.setState((s) => ({
          threads: [home],
          config: s.config && { ...s.config, default_thread: 'home' },
          messages: {}, // what a device that forgets a deleted thread has left
        }))
        const error = mkFrame('error', { ref: frameId, code: 'bad_frame', message: 'unknown thread general' })
        deliver(error)
        const told = () => client.store.getState().messages.home ?? []
        await waitFor(() => told().length === 1, 2000, 'note')
        expect(told()[0]?.id).toBe(refusedMessageNoteId(String(error.id)))
        expect(told()[0]?.text).toMatch(/did not take a message.*Draft the release notes$/s)
        expect(systemRows()).toHaveLength(0)
      })

      it('from a relay that also stores the refusal: still one note, whichever of the two arrives first', async () => {
        const { frameId, msgId } = await ackedMessage()
        const error = mkFrame('error', { ref: frameId, code: 'stale', message: 'Your phone clock is off.' })
        const note = {
          id: refusedMessageNoteId(String(error.id)),
          thread_id: 'general',
          author: 'system',
          kind: 'text',
          text: refusedMessageNote('stale', 'Your phone clock is off.'),
          format: 'plain',
          attachments: [],
          via: 'app',
          created_at: new Date().toISOString(),
        }
        deliver(mkFrame('receipt', { message_id: msgId, state: 'not_delivered' }))
        deliver({
          ...mkFrame('message.stored', { client_msg_id: note.id, message: note }),
          relay: { seq: 9, received_at: note.created_at },
        })
        const refused = Promise.withResolvers<void>()
        client.onFrame('error', () => refused.resolve())
        deliver(error)
        await refused.promise
        await waitFor(() => rows().find((m) => m.id === msgId)?.receipt === 'not_delivered', 2000, 'row marked')
        expect(systemRows()).toHaveLength(1)
      })
    })
  })
})

// The agent's reply as it is being written (protocol reply-partial.ts): the text so far is kept in memory by thread, grows in place, goes when the real message arrives in the same update, when the reply is refused, and when the connection is new. Never a row, never saved.
describe('socket frames live reply', () => {
  const partial = (text: string, over: Record<string, unknown> = {}) =>
    mkFrame('reply.partial', { thread_id: 'general', key: 'toolu_1', text, state: 'writing', ...over } as never)
  const live = () => useLiveReply.getState().byThread.general

  describe('reply.partial in the app', () => {
    it('the real message takes its place: the row goes with it, and another thread is left alone', async () => {
      deliver(partial('Half'))
      deliver(partial('Elsewhere', { thread_id: 'trip', key: 'toolu_2' }))
      await waitFor(
        () => live()?.text === 'Half' && useLiveReply.getState().byThread.trip !== undefined,
        2000,
        'two rows',
      )
      deliver(mkFrame('reply', { message: agentRow(newId('m'), 'Half of an answer, whole.'), ...STAMP(1) }))
      await waitFor(() => client.store.getState().messages.general?.length === 1, 2000, 'the message')
      expect(live()).toBeUndefined()
      expect(useLiveReply.getState().byThread.trip?.text).toBe('Elsewhere')
      expect(takeLanded('general')).toBe(true) // the timeline is told once that this message took over from a live row
      expect(takeLanded('general')).toBe(false)
      expect(takeLanded('trip')).toBe(false)
    })

    it('a piece is added only to the text it follows, and one that does not fit asks for the whole text', async () => {
      const close = noteOpen('general')
      const first = partial('One')
      deliver(first)
      deliver(partial(' wrong', { onto: newUlid() }))
      deliver(partial(' other', { onto: first.id, key: 'toolu_2' }))
      expect(live()?.text).toBe('One')
      deliver(partial(' two', { onto: first.id }))
      expect(live()?.text).toBe('One two')
      await Promise.resolve()
      expect(socket.of('visibility').map((f) => f.open)).toEqual([['general'], ['general']]) // opened, then asked once
      close()
    })
  })
})

// The last pane lines of a quiet session (protocol quiet-lines.ts): the app says in its hello that it reads them, keeps what arrives IN MEMORY only (never in the thread's rows, the saved cache or the sequence), and cleans it again before it can be drawn.
describe('socket frames quiet lines', () => {
  const frame = (id: string, lines: unknown) =>
    mkFrame('quiet.lines', { message_id: id, thread_id: 'general', lines } as never)

  describe('quiet.lines', () => {
    it('what is drawn is cleaned again: control characters, secrets, mail addresses', async () => {
      const GH = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`
      const id = 'm_01JBF3V7Q8K2M4N6P8R0S1T2V4'
      deliver(frame(id, ['b[31m', `token=${GH}`, 'mail me@example.com']))
      await waitFor(() => useQuietLines.getState().byMessage[id] !== undefined, 2000, 'lines')
      const got = useQuietLines.getState().byMessage[id] ?? []
      expect(got).toHaveLength(3)
      expect(JSON.stringify(got)).not.toContain(GH)
      expect(JSON.stringify(got)).not.toContain('me@example.com')
      expect([...got.join('')].some((c) => c.charCodeAt(0) < 32)).toBe(false)
    })
  })
})

// The threads family (src/lib/socket-frames-threads.ts): thread list, status, presence and read marks still reach the store.
describe('socket frames threads', () => {
  const thread = (id: string, order: number) => ({
    id,
    name: id,
    kind: 'agent',
    order,
    notify: 'all',
    archived: false,
    created_at: AT,
  })

  describe('a replayed config.sync', () => {
    const config = () => {
      const c = client.store.getState().config
      if (!c) throw new Error('no config')
      return c
    }
    const ids = () => client.store.getState().threads.map((t) => t.id)
    const sync = (seq: number, rev: number, extra: string[], over: object = {}) => {
      const cfg = {
        ...config(),
        rev,
        threads: [
          ...config().threads.filter((t) => !extra.includes(t.id)),
          ...extra.map((id) => thread(id, 1000) as never),
        ],
      }
      return mkFrame('config.sync', { rev, config: cfg, ...STAMP(seq), ...over })
    }
    const page = (to_seq: number, frames: unknown[], more = false) =>
      deliver(mkFrame('catchup.batch', { from_seq: 1, to_seq, frames, more } as never))
    const seq = (n: number) => waitFor(() => client.store.getState().lastSeq === n, 2000, `seq ${n}`)

    it('never replaces the config of `ready`, not even with a higher rev: a restored Mac counts from a lower one', async () => {
      const ready = config()
      const seen = new Set<number | undefined>()
      const off = client.store.subscribe((s) => seen.add(s.config?.rev))
      page(1, [sync(1, ready.rev + 9, ['old'])], true)
      page(2, [sync(2, ready.rev, [])])
      await seq(2)
      off()
      expect([...seen]).toEqual([ready.rev])
      expect(ids()).toEqual(ready.threads.map((t) => t.id))
    })
  })
})

// What every device does with the Mac's row about a message the owner edited or withdrew while it waited (lib/socket-state.ts), and what the client makes of the Mac's answer (lib/socketWaiting.ts).
describe('waiting change', () => {
  const rows = () => client.store.getState().messages.general ?? []
  const base = {
    thread_id: 'general',
    kind: 'text',
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: AT,
  } satisfies Partial<MessageT>
  const stored = (seq: number, id: string, text: string) => {
    const message = { ...base, id, author: 'owner', text, seq } as MessageT
    deliver({ ...mkFrame('message.stored', { client_msg_id: id, message }), ...STAMP(seq) })
  }
  const changed = (seq: number, waiting_change: { message_id: string; text?: string }) =>
    deliver({
      ...mkFrame('reply', {
        message: {
          ...base,
          id: newId('m'),
          author: 'system',
          text: 'You changed a message.',
          waiting_change,
        } as MessageT,
        silent: true,
      }),
      ...STAMP(seq),
    })
  const owners = () => rows().filter((m) => m.author === 'owner')

  it('a withdrawn message leaves the thread, and an older copy of it does not come back', async () => {
    const a = newId('m')
    const b = newId('m')
    stored(1, a, 'Book the hotel')
    stored(2, b, 'Pack the boots')
    changed(3, { message_id: a })
    await waitFor(() => rows().some((m) => m.waiting_change), 2000, 'the row')
    expect(owners().map((m) => m.text)).toEqual(['Pack the boots'])
    stored(1, a, 'Book the hotel')
    stored(4, newId('m'), 'later')
    await waitFor(() => owners().some((m) => m.text === 'later'), 2000, 'a later message')
    expect(owners().map((m) => m.text)).toEqual(['Pack the boots', 'later'])
    expect(client.store.getState().unread.general ?? 0).toBe(0)
  })

  it('an edited message shows its newest words, also over an older copy', async () => {
    const a = newId('m')
    stored(1, a, 'Book the hotel')
    changed(2, { message_id: a, text: 'Book the hostel' })
    changed(3, { message_id: a, text: 'Book the cabin' })
    await waitFor(() => rows().filter((m) => m.waiting_change).length === 2, 2000, 'both rows')
    expect(owners().map((m) => m.text)).toEqual(['Book the cabin'])
    stored(1, a, 'Book the hotel')
    stored(4, newId('m'), 'later')
    await waitFor(() => owners().length === 2, 2000, 'a later message')
    expect(owners()[0]?.text).toBe('Book the cabin')
  })

  it('an answer for another thread, or a change with no outcome, is never shown as done', async () => {
    const id = newId('m')
    const answer = (over: Record<string, unknown>) =>
      createSocketWaiting({
        ask: async (f) => ({
          ...mkFrame('waiting.result', { request_id: f.request_id, thread_id: 'general', items: [] } as never),
          ...over,
        }),
      })
    await expect(answer({ thread_id: 'trip', outcome: 'done' }).withdraw('general', id)).rejects.toThrow()
    await expect(answer({}).withdraw('general', id)).rejects.toThrow()
    await expect(answer({ outcome: 'taken' }).replace('general', id, 'x')).resolves.toEqual({
      items: [],
      outcome: 'taken',
    })
  })
})
