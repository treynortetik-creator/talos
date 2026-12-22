// @vitest-environment node
// Issue 1961: a day heading never goes back to an earlier day, whatever order the row times are in.
import { type MessageT, newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { orderTimelineRows } from '../../src/features/threads/Timeline.tsx'
import { dayLabel } from '../../src/lib/format.ts'
import { connectedRig, type Rig } from '../helpers/socket-frames.ts'

const now = new Date()
const at = (daysAgo: number, h: number, m: number) =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, h, m).toISOString()
const row = (id: string, author: MessageT['author'], created_at: string, seq?: number): MessageT => ({
  id,
  thread_id: 'general',
  author,
  kind: 'text',
  text: id,
  format: 'plain',
  attachments: [],
  via: 'app',
  created_at,
  ...(seq !== undefined ? { seq } : {}),
})
const headings = (rows: ReturnType<typeof orderTimelineRows>) =>
  rows.map((r) => dayLabel(r.at)).filter((d, i, days) => i === 0 || d !== days[i - 1])

describe('a message that waited in the outbox across midnight', () => {
  let rig: Rig
  beforeEach(async () => {
    rig = await connectedRig()
  })
  afterEach(async () => {
    await rig.stop()
  })

  it('is stored below the reply that landed first, with no second Yesterday heading', async () => {
    const stamp = (seq: number, received_at: string) => ({ relay: { seq, received_at } })
    const early = newId('m')
    rig.relay.sendToApps(mkFrame('reply', { message: row(early, 'agent', at(1, 22, 0)), ...stamp(5, at(1, 22, 0)) }))
    await waitFor(() => rig.client.store.getState().messages.general?.length === 1, 2000, 'first')
    // Send pressed at 23:58 yesterday with no signal: the optimistic row, as the composer adds it.
    const mine = newId('m')
    rig.client.store.setState((s) => ({
      ...s,
      messages: { ...s.messages, general: [...(s.messages.general ?? []), row(mine, 'owner', at(1, 23, 58))] },
    }))
    // A scheduled job's reply lands at 00:05 today, then the message is stored at 00:10.
    const job = newId('m')
    rig.relay.sendToApps(mkFrame('reply', { message: row(job, 'agent', at(0, 0, 5)), ...stamp(6, at(0, 0, 5)) }))
    rig.relay.sendToApps(
      mkFrame('message.stored', {
        client_msg_id: mine,
        message: row(mine, 'owner', at(0, 0, 10), 7),
        ...stamp(7, at(0, 0, 10)),
      }),
    )
    await waitFor(
      () => rig.client.store.getState().messages.general?.find((m) => m.id === mine)?.seq === 7,
      2000,
      'stored',
    )
    const s = rig.client.store.getState()
    const rows = orderTimelineRows(s.messages.general ?? [], s.cards, Date.now())
    expect(headings(rows)).toEqual(['Yesterday', 'Today'])
    // Only the heading's time moves: the bubble still shows when Send was pressed.
    expect(rows.find((r) => r.key === mine)?.message?.created_at).toBe(at(1, 23, 58))
  })
})

describe('rows without a seq', () => {
  const thread = [
    row('early', 'agent', at(1, 22, 0), 5),
    row('job', 'agent', at(0, 0, 5), 6),
    row('mine', 'owner', at(1, 23, 58), 7),
  ]

  it.each([
    ['an owner message still in the outbox or waiting for a retry', row('waiting', 'owner', at(1, 23, 59))],
    ['an app notice', row('note', 'system', at(1, 23, 59))],
  ])('%s opens no second Yesterday heading', (_name, extra) => {
    const rows = orderTimelineRows([...thread, extra], [])
    expect(rows.map((r) => r.key)).toEqual(['early', 'job', 'mine', extra.id])
    expect(headings(rows)).toEqual(['Yesterday', 'Today'])
  })
})
