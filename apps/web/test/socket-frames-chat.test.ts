// @vitest-environment node
// The chat family (src/lib/socket-frames-chat.ts): a frame of each kind still reaches the store the way it did when the
// handlers lived inside createSocketClient.
import { newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AT, connectedRig, type Rig, STAMP } from './helpers/socket-frames.ts'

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
    await waitFor(() => rig.client.store.getState().messages.general?.[0]?.receipt === 'not_delivered', 2000, 'receipt')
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
        mkFrame('message.stored', { client_msg_id: id, message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 } }),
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
        mkFrame('message.stored', { client_msg_id: id, message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 } }),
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

  it("a delivered receipt carries the message's undo point; a later receipt without one, or the stored copy again, keeps it", async () => {
    const id = newId('m')
    rig.relay.sendToApps(
      mkFrame('message.stored', { client_msg_id: id, message: { ...agentRow(id, 'mine'), author: 'owner', seq: 9 } }),
    )
    await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'stored')
    rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state: 'delivered', undo: { state: 'ready' } }))
    await waitFor(() => rig.client.store.getState().messages.general?.[0]?.undo !== undefined, 2000, 'undo')
    expect(rig.client.store.getState().messages.general?.[0]?.undo).toEqual({ state: 'ready' })
    rig.relay.sendToApps(mkFrame('receipt', { message_id: id, state: 'seen' }))
    // the stored copy again, with an undo point this build cannot read (it parses as absent): the row keeps its own
    const unreadable = { ...agentRow(id, 'mine'), author: 'owner', seq: 9, undo: { state: 'archived' } }
    rig.relay.sendToApps(mkFrame('message.stored', { client_msg_id: id, message: unreadable }))
    await waitFor(() => rig.client.store.getState().messages.general?.[0]?.receipt === 'seen', 2000, 'seen')
    expect(rig.client.store.getState().messages.general?.[0]?.undo).toEqual({ state: 'ready' })
  })
})
