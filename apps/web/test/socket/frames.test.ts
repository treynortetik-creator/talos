// @vitest-environment node
import {
  type MessageT,
  newId,
  QUIET_LINES_FEATURE,
  REPLY_PARTIAL_FEATURE,
  refusedMessageNote,
  refusedMessageNoteId,
} from '@talos-app/protocol'
import { buildCard, mkFrame, t, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { takeLanded, useLiveReply } from '../../src/features/threads/liveReply.ts'
import { useQuietLines } from '../../src/features/threads/quietLines.ts'
import { createSocketWaiting } from '../../src/lib/socketWaiting.ts'
import { AT, connectedRig, type Rig, STAMP } from '../helpers/socket-frames.ts'

// The cards family (src/lib/socket-frames-cards.ts): cards, MCP app views and the inbox still reach the store as before.
describe('socket frames cards', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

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
    it('card.create adds the card and card.update changes its state and moves lastSeq', async () => {
      const card = buildCard({ thread_id: 'general' })
      rig.relay.sendToApps(mkFrame('card.create', { card, ...STAMP(5) }))
      await waitFor(() => rig.client.store.getState().cards.length === 1, 2000, 'card')
      rig.relay.sendToApps(mkFrame('card.update', { card_id: card.id, state: 'done', ...STAMP(6) }))
      await waitFor(() => rig.client.store.getState().cards[0]?.state === 'done', 2000, 'done')
      expect(rig.client.store.getState().lastSeq).toBe(6)
    })

    it('a live inbox.item is listed and counted unread once, and inbox.update changes it', async () => {
      const id = newId('e')
      rig.relay.sendToApps(mkFrame('inbox.item', { item: inboxItem(id), ...STAMP(2) }))
      await waitFor(() => rig.client.store.getState().inbox.length === 1, 2000, 'item')
      expect(rig.client.store.getState().unread.general).toBe(1)
      rig.relay.sendToApps(mkFrame('inbox.item', { item: inboxItem(id), ...STAMP(3) })) // the same item again: not new
      rig.relay.sendToApps(mkFrame('inbox.update', { event_id: id, state: 'done', priority: 'high', ...STAMP(4) }))
      await waitFor(() => rig.client.store.getState().inbox[0]?.state === 'done', 2000, 'updated')
      const s = rig.client.store.getState()
      expect(s.inbox).toHaveLength(1)
      expect(s.inbox[0]?.priority).toBe('high')
      expect(s.unread.general).toBe(1)
    })

    it('app.update records the state of a view', async () => {
      const view = `av_${'0'.repeat(26)}`
      rig.relay.sendToApps(
        mkFrame('app.update', {
          view_id: view,
          thread_id: 'general',
          state: 'closed',
          reason: 'done here',
          ...STAMP(8),
        }),
      )
      await waitFor(() => rig.client.store.getState().appStates[view] !== undefined, 2000, 'view state')
      expect(rig.client.store.getState().appStates[view]).toEqual({ state: 'closed', reason: 'done here' })
      expect(rig.client.store.getState().lastSeq).toBe(8)
    })
  })

  describe('the explanation on a permission card', () => {
    const READY = { status: 'ready', tag: 'Deletes', mismatch: true, sentence: 'It deletes things.' } as const
    const send = (cardId: string, seq: number, extra: Record<string, unknown>) =>
      rig.relay.sendToApps(mkFrame('card.update', { card_id: cardId, ...extra, ...STAMP(seq) }))
    const withCard = async (explain: unknown) => {
      const card = buildCard({ thread_id: 'general', ...(explain ? { explain } : {}) } as never)
      rig.relay.sendToApps(mkFrame('card.create', { card, ...STAMP(5) }))
      await waitFor(() => rig.client.store.getState().cards.length === 1, 2000, 'card')
      return card
    }
    const shown = () => rig.client.store.getState().cards[0]

    it('pending to ready: sets the explanation and leaves the state alone, even a state that moved on', async () => {
      const card = await withCard({ status: 'pending' })
      send(card.id, 6, { state: 'resolved' })
      await waitFor(() => shown()?.state === 'resolved', 2000, 'resolved')
      send(card.id, 7, { state: 'pending', explain: READY })
      await waitFor(() => shown()?.explain?.status === 'ready', 2000, 'explain')
      expect(shown()?.explain).toEqual(READY)
      expect(shown()?.state).toBe('resolved')
    })

    it('pending to failed is accepted', async () => {
      const card = await withCard({ status: 'pending' })
      send(card.id, 6, { state: 'pending', explain: { status: 'failed' } })
      await waitFor(() => shown()?.explain?.status === 'failed', 2000, 'failed')
    })

    it('the first answer wins: a ready one is never overwritten, nothing goes back to pending', async () => {
      const card = await withCard({ status: 'pending' })
      send(card.id, 6, { state: 'pending', explain: READY })
      await waitFor(() => shown()?.explain?.status === 'ready', 2000, 'ready')
      send(card.id, 7, { state: 'pending', explain: { status: 'failed' } })
      send(card.id, 8, { state: 'pending', explain: { status: 'pending' } })
      send(card.id, 9, {
        state: 'pending',
        explain: { ...READY, tag: 'Reads files', mismatch: false, sentence: 'Lists files.' },
      })
      await waitFor(() => rig.client.store.getState().lastSeq === 9, 2000, 'all three frames')
      expect(shown()?.explain).toEqual(READY)
    })

    it('a card that never had an explanation does not grow one from an update', async () => {
      const card = await withCard(undefined)
      send(card.id, 6, { state: 'pending', explain: READY })
      await waitFor(() => rig.client.store.getState().lastSeq === 6, 2000, 'frame')
      expect(shown()?.explain).toBeUndefined()
    })
  })
})

// The catch-up family (src/lib/socket-frames-catchup.ts): ready, batches, the reset and the summary still move the store
// and lastSeq the way they did inside createSocketClient.
describe('socket frames catchup', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

  const row = (id: string, seq?: number) => ({
    id,
    thread_id: 'general',
    author: 'agent',
    kind: 'text',
    text: id,
    format: 'plain',
    attachments: [],
    via: 'app',
    created_at: AT,
    ...(seq !== undefined ? { seq } : {}),
  })

  describe('catch-up frames', () => {
    it('ready bumps readySeq and takes the presence it carries', async () => {
      const before = rig.client.store.getState().readySeq ?? 0
      rig.relay.sendToApps(
        mkFrame('ready', {
          session_id: 'sess_catchup',
          policy: { max_frame_bytes: 262144, ping_ms: 25000 },
          server_seq: 40,
          presence: { bridge_online: true, last_seen: AT, queue_depth: 2 },
          not_delivered: [],
        }),
      )
      await waitFor(() => (rig.client.store.getState().readySeq ?? 0) > before, 2000, 'ready')
      expect(rig.client.store.getState().presence.queue_depth).toBe(2)
      expect(rig.client.store.getState().serverSeq).toBe(40)
    })

    it('ready says what waits for a pairing: a row it names waits, also one that comes later; one it no longer names does not', async () => {
      const ready = (waiting?: string[]) =>
        rig.relay.sendToApps(
          mkFrame('ready', {
            session_id: 'sess_catchup',
            policy: { max_frame_bytes: 262144, ping_ms: 25000 },
            server_seq: 40,
            presence: { bridge_online: true, last_seen: AT, queue_depth: 2 },
            ...(waiting ? { waiting } : {}),
          }),
        )
      const [held, later] = [newId('m'), newId('m')]
      const receipt = (id: string) => rig.client.store.getState().messages.general?.find((m) => m.id === id)?.receipt
      const stored = (id: string, seq: number) =>
        rig.relay.sendToApps(
          mkFrame('message.stored', { client_msg_id: id, message: { ...row(id, seq), author: 'owner' } }),
        )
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

    it('catchup.batch applies its stored frames without counting them unread, and lastSeq reaches to_seq', async () => {
      const id = newId('m')
      rig.relay.sendToApps(
        mkFrame('catchup.batch', {
          from_seq: 0,
          to_seq: 12,
          more: false,
          frames: [{ ...mkFrame('reply', { message: row(id, 11) }), ...STAMP(11) }],
        }),
      )
      await waitFor(() => rig.client.store.getState().lastSeq === 12, 2000, 'to_seq')
      const s = rig.client.store.getState()
      expect(s.messages.general?.map((m) => m.id)).toEqual([id])
      expect(s.unread.general ?? 0).toBe(0)
    })

    it('catchup.reset drops rows below min_seq, and catchup.summary is stored', async () => {
      const old = newId('m')
      const kept = newId('m')
      rig.relay.sendToApps(mkFrame('reply', { message: row(old, 2), ...STAMP(2) }))
      rig.relay.sendToApps(mkFrame('reply', { message: row(kept, 30), ...STAMP(30) }))
      await waitFor(() => rig.client.store.getState().messages.general?.length === 2, 2000, 'rows')
      rig.relay.sendToApps(mkFrame('catchup.reset', { min_seq: 20 }))
      await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'reset')
      expect(rig.client.store.getState().messages.general?.[0]?.id).toBe(kept)
      rig.relay.sendToApps(mkFrame('catchup.summary', { since_seq: 1, threads: [], open_cards: 3 }))
      await waitFor(() => rig.client.store.getState().catchup !== null, 2000, 'summary')
      expect(rig.client.store.getState().catchup).toMatchObject({ since_seq: 1, open_cards: 3 })
    })

    it('catchup.reset puts lastSeq at min_seq - 1 when the device is ahead of a restored relay', async () => {
      rig.relay.sendToApps(mkFrame('reply', { message: row(newId('m'), 900), ...STAMP(900) }))
      await waitFor(() => rig.client.store.getState().lastSeq === 900, 2000, 'ahead at 900')
      // the relay came back from a backup with nothing below seq 1 to offer and a lower max: it resyncs the device (hub-history.ts sendCatchup, `since > maxSeq`)
      rig.relay.sendToApps(mkFrame('catchup.reset', { min_seq: 1 }))
      await waitFor(() => rig.client.store.getState().lastSeq === 0, 2000, 'reset to the relay floor')
      rig.relay.sendToApps(mkFrame('reply', { message: row(newId('m'), 301), ...STAMP(301) }))
      await waitFor(() => rig.client.store.getState().lastSeq === 301, 2000, 'live again')
    })

    it('catchup.reset for a device behind the floor gives min_seq - 1, as before', async () => {
      rig.relay.sendToApps(mkFrame('reply', { message: row(newId('m'), 5), ...STAMP(5) }))
      await waitFor(() => rig.client.store.getState().lastSeq === 5, 2000, 'at 5')
      rig.relay.sendToApps(mkFrame('catchup.reset', { min_seq: 20 }))
      await waitFor(() => rig.client.store.getState().lastSeq === 19, 2000, 'floor')
    })
  })
})

// The chat family (src/lib/socket-frames-chat.ts): a frame of each kind still reaches the store the way it did when the
// handlers lived inside createSocketClient.
describe('socket frames chat', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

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

  describe('chat frames', () => {
    it("the stored copy of a message keeps the time the owner sent it, not the relay's later stamp", async () => {
      const id = newId('m')
      const sent = '2030-03-05T06:45:00.000Z'
      const delivered = '2030-03-05T06:50:00.000Z'
      const row = (created_at: string, seq?: number) => ({
        ...agentRow(id, 'queued while the relay was away'),
        author: 'owner',
        created_at,
        ...(seq !== undefined ? { seq } : {}),
      })
      rig.client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [row(sent) as never] } }))
      rig.relay.sendToApps(mkFrame('message.stored', { client_msg_id: id, message: row(delivered, 9), ...STAMP(9) }))
      await waitFor(() => rig.client.store.getState().messages.general?.[0]?.seq === 9, 2000, 'stored copy')
      expect(rig.client.store.getState().messages.general?.[0]).toMatchObject({ id, created_at: sent, seq: 9 })
    })

    it('a live reply is added to its thread, moves lastSeq and counts as unread', async () => {
      const id = newId('m')
      rig.relay.sendToApps(mkFrame('reply', { message: agentRow(id, 'hello'), ...STAMP(7) }))
      await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'reply')
      const s = rig.client.store.getState()
      expect(s.messages.general?.[0]).toMatchObject({ id, text: 'hello', seq: 7 })
      expect(s.lastSeq).toBe(7)
      expect(s.unread.general).toBe(1)
    })

    it('a non-silent system notice counts as unread like the relay counts it; a silent one does not; a ready that agrees changes nothing', async () => {
      const notice = (text: string, extra: Record<string, unknown>) => ({
        ...agentRow(newId('m'), text),
        author: 'system',
        ...extra,
      })
      rig.relay.sendToApps(mkFrame('reply', { message: notice('quiet', {}), silent: true, ...STAMP(7) }))
      rig.relay.sendToApps(mkFrame('reply', { message: notice('loud', {}), ...STAMP(8) }))
      await waitFor(() => rig.client.store.getState().messages.general?.length === 2, 2000, 'both notices')
      expect(rig.client.store.getState().unread.general).toBe(1)
      // the relay counts the same one row, so the next ready leaves the badge where it is
      rig.relay.sendToApps(
        mkFrame('ready', {
          session_id: 'sess_unread',
          policy: { max_frame_bytes: 262144, ping_ms: 25000 },
          server_seq: 99,
          presence: { bridge_online: true, last_seen: AT, queue_depth: 0 },
          unread: { general: 1 },
        }),
      )
      await waitFor(() => (rig.client.store.getState().readySeq ?? 0) >= 2, 2000, 'ready')
      expect(rig.client.store.getState().unread.general).toBe(1)
    })

    it('a transcript fills in the voice note it names, and a not_delivered receipt marks the row', async () => {
      const id = newId('m')
      rig.relay.sendToApps(
        mkFrame('reply', { message: { ...agentRow(id, 'x'), author: 'owner', kind: 'voice_note' }, ...STAMP(3) }),
      )
      await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'row')
      rig.relay.sendToApps(
        mkFrame('transcript', { message_id: id, text: 'said this', engine: 'test', status: 'done', ...STAMP(4) }),
      )
      rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state: 'not_delivered' }))
      await waitFor(
        () => rig.client.store.getState().messages.general?.[0]?.receipt === 'not_delivered',
        2000,
        'receipt',
      )
      const row = rig.client.store.getState().messages.general?.[0]
      expect(row?.transcript).toEqual({ text: 'said this', engine: 'test', status: 'done' })
      expect(rig.client.store.getState().lastSeq).toBe(4)
    })

    it('message.stored keeps a not_delivered mark the receipt set earlier', async () => {
      const id = newId('m')
      rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state: 'not_delivered' }))
      rig.relay.sendToApps(
        mkFrame('message.stored', { client_msg_id: id, message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 } }),
      )
      await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'stored')
      expect(rig.client.store.getState().messages.general?.[0]?.receipt).toBe('not_delivered')
      expect(rig.client.store.getState().lastSeq).toBe(9)
    })

    it('a refused message the Mac takes later (its phone was paired again) stays delivered when its stored copy comes back', async () => {
      const id = newId('m')
      const stored = () =>
        rig.relay.sendToApps(
          mkFrame('message.stored', {
            client_msg_id: id,
            message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 },
          }),
        )
      const receipt = () => rig.client.store.getState().messages.general?.[0]?.receipt
      rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state: 'not_delivered' }))
      stored()
      await waitFor(() => receipt() === 'not_delivered', 2000, 'not delivered')
      rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state: 'delivered' }))
      await waitFor(() => receipt() === 'delivered', 2000, 'delivered')
      stored()
      await new Promise((r) => setTimeout(r, 50))
      expect(receipt()).toBe('delivered')
    })

    it('a waiting message keeps its mark when its stored copy comes back, and an old mark never takes a settled row back', async () => {
      const id = newId('m')
      const stored = () =>
        rig.relay.sendToApps(
          mkFrame('message.stored', {
            client_msg_id: id,
            message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 },
          }),
        )
      const receipt = () => rig.client.store.getState().messages.general?.[0]?.receipt
      const say = (state: 'waiting' | 'delivered' | 'not_delivered') =>
        rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state }))
      const settle = () => new Promise((r) => setTimeout(r, 50))
      say('waiting')
      stored()
      await waitFor(() => receipt() === 'waiting', 2000, 'waiting')
      for (const state of ['delivered', 'not_delivered'] as const) {
        say(state)
        await waitFor(() => receipt() === state, 2000, state)
        say('waiting')
        stored()
        await settle()
        expect(receipt()).toBe(state)
      }
    })
  })
})

// The delivery family (src/lib/socket-frames-delivery.ts): the device pin, acks and errors still act on the client.
describe('socket frames delivery', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

  describe('delivery frames', () => {
    it('device.pinned for this device sets the pin, and one for another device is ignored', async () => {
      const mine = rig.client.store.getState().deviceId as string
      expect(rig.client.store.getState().devicePinned).toBe(true)
      rig.relay.sendToApps(mkFrame('device.pinned', { device_id: 'd_aaaaaaaaaaaaaaaaaaaa', ok: false }))
      rig.relay.sendToApps(mkFrame('device.pinned', { device_id: mine, ok: false }))
      await waitFor(() => rig.client.store.getState().devicePinned === false, 2000, 'unpinned')
      rig.relay.sendToApps(mkFrame('device.pinned', { device_id: mine, ok: true }))
      await waitFor(() => rig.client.store.getState().devicePinned === true, 2000, 'pinned')
    })

    it('an error with no ref and device_not_pinned clears the pin; sig_invalid adds a system row', async () => {
      rig.relay.sendToApps(mkFrame('error', { code: 'sig_invalid', message: 'bad' }))
      await waitFor(() => Object.values(rig.client.store.getState().messages).flat().length === 1, 2000, 'row')
      expect(Object.values(rig.client.store.getState().messages).flat()[0]).toMatchObject({
        author: 'system',
        text: 'A message failed its security check and was dropped.',
      })
      rig.relay.sendToApps(mkFrame('error', { code: 'device_not_pinned', message: 'wait' }))
      await waitFor(() => rig.client.store.getState().devicePinned === false, 2000, 'unpinned')
    })

    it('an ack for an unknown ref is harmless, and an error the client asked about reaches its listener', async () => {
      const heard: unknown[] = []
      rig.client.onFrame('error', (f) => heard.push(f))
      rig.relay.sendToApps(mkFrame('ack', { ref: '01J00000000000000000000000', seq: 5 }))
      rig.relay.sendToApps(mkFrame('error', { code: 'rate_limited', message: 'slow down' }))
      await waitFor(() => heard.length === 1, 2000, 'dispatch emits the error')
      expect(rig.client.store.getState().lastSeq).toBe(0) // an ack never moves lastSeq
    })

    describe('a message the Mac refuses after the relay acked it', () => {
      const rows = () => rig.client.store.getState().messages.general ?? []
      const systemRows = () => rows().filter((m) => m.author === 'system')

      /** Sends one message and waits until the relay has acked it, so the app no longer holds its signed frame. */
      async function ackedMessage() {
        await rig.client.sendMessage({ threadId: 'general', text: 'Draft the release notes' })
        await waitFor(() => rows().some((m) => m.author === 'owner' && m.receipt === 'sent'), 2000, 'sent')
        await waitFor(() => rig.client.meta.getState().queuedIds.length === 0, 2000, 'acked and out of the queue')
        const frame = rig.relay.frames.find((f) => f.direction === 'from_app' && f.raw.type === 'message')?.raw
        return { frameId: String(frame?.id), msgId: String(frame?.client_msg_id) }
      }

      it('from a relay that only passes the error on: the row is marked not delivered and the reason is in the thread', async () => {
        const { frameId, msgId } = await ackedMessage()
        const error = mkFrame('error', { ref: frameId, code: 'bad_frame', message: 'unknown thread general' })
        rig.relay.sendToApps(error)
        await waitFor(() => rows().find((m) => m.id === msgId)?.receipt === 'not_delivered', 2000, 'row marked')
        expect(systemRows().map((m) => m.text)).toEqual([refusedMessageNote('bad_frame', 'unknown thread general')])
        expect(systemRows()[0]?.id).toBe(refusedMessageNoteId(String(error.id)))
        // a late "delivered" for it (an old receipt in a catch-up) must not turn the row back
        rig.relay.sendToApps(
          mkFrame('message.stored', { client_msg_id: msgId, message: rows().find((m) => m.id === msgId) }),
        )
        await new Promise((r) => setTimeout(r, 30))
        expect(rows().find((m) => m.id === msgId)?.receipt).toBe('not_delivered')
      })

      it('its thread was deleted meanwhile: the note is in the default thread and holds the words, even with the rows gone', async () => {
        const { frameId } = await ackedMessage()
        const { threads } = rig.client.store.getState()
        const home = {
          ...(threads.find((t) => t.id === 'general') as (typeof threads)[number]),
          id: 'home',
          name: 'Home',
        }
        rig.client.store.setState((s) => ({
          threads: [home],
          config: s.config && { ...s.config, default_thread: 'home' },
          messages: {}, // what a device that forgets a deleted thread has left
        }))
        const error = mkFrame('error', { ref: frameId, code: 'bad_frame', message: 'unknown thread general' })
        rig.relay.sendToApps(error)
        const told = () => rig.client.store.getState().messages.home ?? []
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
        rig.relay.sendToApps(mkFrame('receipt', { message_id: msgId, state: 'not_delivered' }))
        rig.relay.sendToApps({
          ...mkFrame('message.stored', { client_msg_id: note.id, message: note }),
          relay: { seq: 9, received_at: note.created_at },
        })
        rig.relay.sendToApps(error)
        await waitFor(() => rows().find((m) => m.id === msgId)?.receipt === 'not_delivered', 2000, 'row marked')
        await new Promise((r) => setTimeout(r, 30))
        expect(systemRows()).toHaveLength(1)
      })

      it('one that only waits for this device to be paired is marked waiting, not lost; a real refusal later still counts', async () => {
        const { frameId, msgId } = await ackedMessage()
        const receipt = () => rows().find((m) => m.id === msgId)?.receipt
        const words = 'Pair this phone with your new Mac.'
        rig.relay.sendToApps(
          mkFrame('error', { ref: frameId, code: 'device_not_pinned', message: words, waiting: true }),
        )
        await waitFor(() => receipt() === 'waiting', 2000, 'row waits')
        expect(systemRows().map((m) => m.text)).toEqual([words])
        expect(rig.client.store.getState().devicePinned).toBe(false)
        rig.relay.sendToApps(mkFrame('error', { ref: frameId, code: 'sig_invalid', message: 'signature check failed' }))
        await waitFor(() => receipt() === 'not_delivered', 2000, 'row refused')
      })

      it('an error for a frame this device never sent as a message changes no row', async () => {
        const { msgId } = await ackedMessage()
        rig.relay.sendToApps(
          mkFrame('error', { ref: '01J00000000000000000000000', code: 'bad_frame', message: 'nope' }),
        )
        await new Promise((r) => setTimeout(r, 30))
        expect(rows().find((m) => m.id === msgId)?.receipt).toBe('sent')
        expect(systemRows()).toHaveLength(0)
      })
    })
  })
})

// The agent's reply as it is being written (protocol reply-partial.ts): the text so far is kept in memory by thread, grows in place, goes
// when the real message arrives in the same update, when the reply is refused, and when the connection is new. Never a row, never saved.
describe('socket frames live reply', () => {
  let rig: Rig
  beforeEach(async () => {
    useLiveReply.getState().clear()
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

  const partial = (text: string, over: Record<string, unknown> = {}) =>
    mkFrame('reply.partial', { thread_id: 'general', key: 'toolu_1', text, state: 'writing', ...over } as never)
  const live = () => useLiveReply.getState().byThread.general

  describe('reply.partial in the app', () => {
    it('the hello lists the feature, so the relay sends the frame to this app', () => {
      const hello = rig.relay.frames.find((f) => f.raw.type === 'hello')?.raw as { client?: { features?: string[] } }
      expect(hello.client?.features).toContain(REPLY_PARTIAL_FEATURE)
    })

    it('grows in place under its thread, in memory only: not a row, not the sequence', async () => {
      rig.relay.sendToApps(partial('The first'))
      await waitFor(() => live()?.text === 'The first', 2000, 'first text')
      rig.relay.sendToApps(partial('The first half of it'))
      await waitFor(() => live()?.text === 'The first half of it', 2000, 'grown text')
      const state = rig.client.store.getState()
      expect(JSON.stringify(state.messages)).not.toContain('first half')
      expect(state.lastSeq).toBe(0)
    })

    it('the real message takes its place: the row goes with it, and another thread is left alone', async () => {
      rig.relay.sendToApps(partial('Half'))
      rig.relay.sendToApps(partial('Elsewhere', { thread_id: 'trip', key: 'toolu_2' }))
      await waitFor(
        () => live()?.text === 'Half' && useLiveReply.getState().byThread.trip !== undefined,
        2000,
        'two rows',
      )
      rig.relay.sendToApps(
        mkFrame('reply', {
          ...STAMP(1),
          message: {
            id: 'm_01JBF3V7Q8K2M4N6P8R0S1T2V9',
            thread_id: 'general',
            author: 'agent',
            kind: 'text',
            text: 'Half of an answer, whole.',
            format: 'markdown',
            attachments: [],
            via: 'app',
            created_at: AT,
          },
        } as never),
      )
      await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'the message')
      expect(live()).toBeUndefined()
      expect(useLiveReply.getState().byThread.trip?.text).toBe('Elsewhere')
      expect(takeLanded('general')).toBe(true) // the timeline is told once that this message took over from a live row
      expect(takeLanded('general')).toBe(false)
      expect(takeLanded('trip')).toBe(false)
    })

    it(
      'gone drops its own reply only; a new connection drops every row',
      async () => {
        rig.relay.sendToApps(partial('Half'))
        await waitFor(() => live() !== undefined, 2000, 'row')
        rig.relay.sendToApps(partial('', { state: 'gone', key: 'toolu_other' }))
        rig.relay.sendToApps(partial('Half more'))
        await waitFor(() => live()?.text === 'Half more', 2000, 'still there')
        rig.relay.sendToApps(partial('', { state: 'gone' }))
        await waitFor(() => live() === undefined, 2000, 'gone')
        rig.relay.sendToApps(partial('Again', { key: 'toolu_3' }))
        await waitFor(() => live()?.key === 'toolu_3', 2000, 'a new key replaces')
        const was = rig.client.store.getState().readySeq ?? 0
        rig.relay.dropApps()
        await waitFor(() => (rig.client.store.getState().readySeq ?? 0) > was, 6000, 'a new ready')
        expect(live()).toBeUndefined()
      },
      t(60_000),
    )
  })
})

// The last pane lines of a quiet session (protocol quiet-lines.ts): the app says in its hello that it reads them, keeps what arrives IN MEMORY only
// (never in the thread's rows, the saved cache or the sequence), and cleans it again before it can be drawn.
describe('socket frames quiet lines', () => {
  let rig: Rig
  beforeEach(async () => {
    useQuietLines.getState().clear()
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

  const frame = (id: string, lines: unknown) =>
    mkFrame('quiet.lines', { message_id: id, thread_id: 'general', lines } as never)

  describe('quiet.lines', () => {
    it('the hello lists the feature, so the relay sends the frame to this app', () => {
      const hello = rig.relay.frames.find((f) => f.raw.type === 'hello')?.raw as { client?: { features?: string[] } }
      expect(hello.client?.features).toContain(QUIET_LINES_FEATURE)
    })

    it('the lines are kept by message id, in memory only: not a row, not in the store state, not a sequence', async () => {
      rig.relay.sendToApps(frame('m_01JBF3V7Q8K2M4N6P8R0S1T2V3', ['zq-line-one', 'zq-line-two']))
      await waitFor(() => useQuietLines.getState().byMessage.m_01JBF3V7Q8K2M4N6P8R0S1T2V3 !== undefined, 2000, 'lines')
      expect(useQuietLines.getState().byMessage.m_01JBF3V7Q8K2M4N6P8R0S1T2V3).toEqual(['zq-line-one', 'zq-line-two'])
      const state = rig.client.store.getState()
      expect(JSON.stringify(state.messages)).not.toContain('zq-line-one')
      expect(state.lastSeq).toBe(0)
    })

    it('what is drawn is cleaned again: control characters, secrets, mail addresses', async () => {
      const GH = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`
      const id = 'm_01JBF3V7Q8K2M4N6P8R0S1T2V4'
      rig.relay.sendToApps(frame(id, ['b[31m', `token=${GH}`, 'mail me@example.com']))
      await waitFor(() => useQuietLines.getState().byMessage[id] !== undefined, 2000, 'lines')
      const got = useQuietLines.getState().byMessage[id] ?? []
      expect(got).toHaveLength(3)
      expect(JSON.stringify(got)).not.toContain(GH)
      expect(JSON.stringify(got)).not.toContain('me@example.com')
      expect(JSON.stringify(got)).not.toContain('')
    })

    it('a frame that is not lines of text changes nothing, and only a few are kept (the oldest go)', async () => {
      rig.relay.sendToApps(frame('m_01JBF3V7Q8K2M4N6P8R0S1T2V5', [] as never))
      for (let i = 0; i < 60; i++) useQuietLines.getState().set(`m_x${i}`, ['x'])
      expect(Object.keys(useQuietLines.getState().byMessage).length).toBeLessThanOrEqual(40)
      expect(useQuietLines.getState().byMessage.m_x59).toEqual(['x'])
      expect(useQuietLines.getState().byMessage.m_x0).toBeUndefined()
    })
  })
})

// The threads family (src/lib/socket-frames-threads.ts): thread list, status, presence and read marks still reach the store.
describe('socket frames threads', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

  const thread = (id: string, order: number) => ({
    id,
    name: id,
    kind: 'agent',
    order,
    notify: 'all',
    archived: false,
    created_at: AT,
  })

  describe('threads frames', () => {
    it('thread.upsert keeps threads in order, thread.archive flags one, thread.read zeroes its count', async () => {
      rig.relay.sendToApps(mkFrame('thread.upsert', { thread: thread('later', 1002), ...STAMP(1) }))
      rig.relay.sendToApps(mkFrame('thread.upsert', { thread: thread('first', 1001), ...STAMP(2) }))
      await waitFor(() => rig.client.store.getState().threads.some((t) => t.id === 'first'), 2000, 'threads')
      const ids = rig.client.store.getState().threads.map((t) => t.id)
      expect(ids.indexOf('first')).toBeGreaterThanOrEqual(0)
      expect(ids.indexOf('first')).toBeLessThan(ids.indexOf('later'))
      rig.relay.sendToApps(mkFrame('thread.archive', { thread_id: 'later', ...STAMP(3) }))
      await waitFor(
        () => rig.client.store.getState().threads.find((t) => t.id === 'later')?.archived === true,
        2000,
        'archived',
      )
      expect(rig.client.store.getState().lastSeq).toBe(3)
      rig.relay.sendToApps(mkFrame('thread.unread', { thread_id: 'first', count: 3 }))
      await waitFor(() => rig.client.store.getState().unread.first === 3, 2000, 'unread')
      rig.relay.sendToApps(mkFrame('thread.read', { thread_id: 'first', up_to_seq: 3 }))
      await waitFor(() => rig.client.store.getState().unread.first === 0, 2000, 'read')
    })

    it('status and presence replace what the store held', async () => {
      rig.relay.sendToApps(mkFrame('status', { thread_id: 'general', state: 'working', label: 'Reading', since: AT }))
      rig.relay.sendToApps(
        mkFrame('presence', { bridge_online: true, last_seen: AT, queue_depth: 4, features: ['schedules/1'] }),
      )
      await waitFor(() => rig.client.store.getState().presence.queue_depth === 4, 2000, 'presence')
      const s = rig.client.store.getState()
      expect(s.statuses.general).toEqual({ thread_id: 'general', state: 'working', label: 'Reading', since: AT })
      expect(s.presence).toMatchObject({ bridge_online: true, queue_depth: 4, features: ['schedules/1'] })
    })
  })

  describe('a replayed config.sync', () => {
    const config = () => {
      const c = rig.client.store.getState().config
      if (!c) throw new Error('no config')
      return c
    }
    const ids = () => rig.client.store.getState().threads.map((t) => t.id)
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
      rig.relay.sendToApps(mkFrame('catchup.batch', { from_seq: 1, to_seq, frames, more } as never))
    const seq = (n: number) => waitFor(() => rig.client.store.getState().lastSeq === n, 2000, `seq ${n}`)

    it('never replaces the config of `ready`, not even with a higher rev: a restored Mac counts from a lower one', async () => {
      const ready = config()
      const seen = new Set<number | undefined>()
      const off = rig.client.store.subscribe((s) => seen.add(s.config?.rev))
      page(1, [sync(1, ready.rev + 9, ['old'])], true)
      page(2, [sync(2, ready.rev, [])])
      await seq(2)
      off()
      expect([...seen]).toEqual([ready.rev])
      expect(ids()).toEqual(ready.threads.map((t) => t.id))
    })

    it('does not take away a thread a live sync brought, and a live sync with a lower rev still counts', async () => {
      const base = config()
      rig.relay.sendToApps(sync(5, base.rev + 5, ['trip']))
      await waitFor(() => ids().includes('trip'), 2000, 'trip')
      page(3, [mkFrame('config.sync', { rev: base.rev, config: base, ...STAMP(3) })])
      page(6, [])
      await seq(6)
      expect(ids()).toContain('trip')
      expect(config().rev).toBe(base.rev + 5)
      rig.relay.sendToApps(mkFrame('config.sync', { rev: base.rev, config: base, ...STAMP(7) }))
      await seq(7)
      expect(ids()).not.toContain('trip')
      expect(config().rev).toBe(base.rev)
    })

    it('a thread made and removed while away does not come back; one made after the last sync stays', async () => {
      const base = config()
      page(3, [
        mkFrame('thread.upsert', { thread: thread('gone', 1001), ...STAMP(1) }),
        mkFrame('config.sync', { rev: base.rev, config: base, ...STAMP(2) }),
        mkFrame('thread.upsert', { thread: thread('new', 1002), ...STAMP(3) }),
      ])
      await seq(3)
      expect(ids()).not.toContain('gone')
      expect(ids()).toContain('new')
    })
  })
})

// A dropped-frame notice made from an `error` frame carries that frame's own time (issue 1530).
describe('socket notice time', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })
  const notices = () => Object.values(rig.client.store.getState().messages).flat()

  describe('security notice time', () => {
    it('an error frame from earlier makes a notice stamped with the frame time, not the receive time', async () => {
      const ts = new Date(Date.now() - 4 * 3600_000).toISOString()
      rig.relay.sendToApps({ ...mkFrame('error', { code: 'sig_invalid', message: 'bad' }), ts })
      await waitFor(() => notices().length === 1, 2000, 'notice')
      expect(notices()[0]?.created_at).toBe(ts)
    })
  })
})

// What every device does with the Mac's row about a message the owner edited or withdrew while it waited (lib/socket-state.ts), and what
// the client makes of the Mac's answer (lib/socketWaiting.ts).
describe('waiting change', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(() => rig.stop())

  const rows = () => rig.client.store.getState().messages.general ?? []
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
    rig.relay.sendToApps({ ...mkFrame('message.stored', { client_msg_id: id, message }), ...STAMP(seq) })
  }
  const changed = (seq: number, waiting_change: { message_id: string; text?: string }) =>
    rig.relay.sendToApps({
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
    expect(rig.client.store.getState().unread.general ?? 0).toBe(0)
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
