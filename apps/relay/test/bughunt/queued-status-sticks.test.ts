// Bug hunt 2026-11-10, relay #6: the relay derives a `queued` row ("Busy with another task") 30 s after the Mac consumed
// a message with no `seen` receipt. A `seen` that came before the 30 s cancelled the timer; one that came after it left
// the row standing until a reply, a `status` frame from the Mac or the Mac disconnecting, and every `ready` repeated it.
// A message that is settled late (seen, or refused by the Mac) now takes the row back, unless another message in the
// same thread is still waiting unseen.
import { fakeClock, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { advance, kit, silentBridge } from '../core/helpers.ts'

vi.setConfig({ testTimeout: 30_000 })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

it('a late `seen` receipt clears the derived "Busy with another task" row', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const a = await kit(relay).connectedApp()
  const b = await silentBridge(relay, relay.bridgeKey)
  const sent = await a.sendMessage('general', 'when you have a minute')
  await b.reaches('message', sent.id, 1)
  b.ack(sent.id, 'consumed')
  await b.sync()
  await advance(c, 31_000, 1_000)
  await waitFor(() => relay?.runtime.store.getStatus('general')?.state === 'queued', 10_000, 'derived queued row')

  b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' }) // the agent got to it 31 s in
  await b.sync()
  await a.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen')

  expect(relay.runtime.store.getStatus('general')?.state).not.toBe('queued')
  await b.close()
})
