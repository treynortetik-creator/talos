// @vitest-environment node
// What every device does with the Mac's row about a message the owner edited or withdrew while it waited (lib/socket-state.ts), and what
// the client makes of the Mac's answer (lib/socketWaiting.ts).
import { type MessageT, newId } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createSocketWaiting } from '../src/lib/socketWaiting.ts'
import { AT, connectedRig, type Rig, STAMP } from './helpers/socket-frames.ts'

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
