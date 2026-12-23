// @vitest-environment node
// A message the Mac refused (receipt `not_delivered`) sent from another device while this one was away: the relay names it
// in `ready.not_delivered`, then replays the owner's own frame. The row must say it was not delivered, never "Sent".
import { newId, newUlid } from '@talos-app/protocol'
import { mkFrame, waitFor } from '@talos-app/testkit'
import { expect, it } from 'vitest'
import { SNAPSHOT } from '../src/lib/socket-constants.ts'
import { createSocketClient } from '../src/lib/socketClient.ts'
import { createMemoryStorage } from '../src/lib/storage.ts'
import { scriptedSockets } from './helpers/scripted-socket.ts'
import { AT } from './helpers/socket-frames.ts'

it("another device's message the Mac refused is not shown as sent after a catch-up", async () => {
  const lost = newId('m')
  const fine = newId('m')
  const rig = scriptedSockets({ not_delivered: [lost] })
  const storage = createMemoryStorage()
  await storage.put('cache', SNAPSHOT, { messages: {}, lastSeq: 7 })
  const client = createSocketClient({
    storage,
    wsUrl: 'ws://scripted.invalid/ws',
    WebSocketImpl: rig.Impl,
    isOnline: () => true,
  })
  const phone = createSocketClient({ storage: createMemoryStorage() })
  const stored = async (id: string, seq: number) => ({
    ...((await phone.signOwnerFrame({
      v: 1,
      type: 'message',
      id: newUlid(),
      ts: AT,
      thread_id: 'general',
      client_msg_id: id,
      text: 'restart the server',
      attachments: [],
    } as never)) as Record<string, unknown>),
    relay: { seq, received_at: AT },
  })
  const receipt = (id: string) => client.store.getState().messages.general?.find((m) => m.id === id)?.receipt
  try {
    await client.ensureDevice()
    await client.start({ pinned: true })
    await waitFor(() => client.store.getState().connection === 'online', 4000, 'online')
    const frames = [await stored(lost, 8), await stored(fine, 9)]
    rig.push(mkFrame('catchup.batch', { from_seq: 8, to_seq: 9, more: false, frames }))
    expect(receipt(fine)).toBe('sent')
    expect(receipt(lost)).toBe('not_delivered')
  } finally {
    client.close()
  }
})
