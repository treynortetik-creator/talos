// #1809: Main answered a message with only a card. The card is an answer: the 30 s "Busy with another task" row must not
// come up after it, and one that is already up goes back to idle.
import { composePermissionCard, newUlid } from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { advance, kit, silentBridge } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const card = (now: number, id: string) =>
  composePermissionCard({
    request: { request_id: 'abcde', tool_name: 'Read', description: 'Read a file', input_preview: '/tmp/x.txt' },
    card_id: id,
    thread_id: 'general',
    now,
    client_version: '2.1.234',
  })

it('a card that arrives before the 30 s keeps the derived queued row from ever coming up', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const store = relay.runtime.store
  const a = await kit(relay).connectedApp()
  const b = await silentBridge(relay, relay.bridgeKey)
  const sent = await a.sendMessage('general', 'propose a job')
  await b.reaches('message', sent.id, 1)
  b.ack(sent.id, 'consumed')
  await b.sync()
  b.send({ type: 'card.create', card: card(c.now(), `c_${newUlid()}`) })
  await b.sync()
  await advance(c, 40_000, 1_000)
  await b.sync()
  expect(store.getStatus('general')?.state).not.toBe('queued')
  await b.close()
})

it('a card that arrives after the row is up takes it back', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const store = relay.runtime.store
  const a = await kit(relay).connectedApp()
  const b = await silentBridge(relay, relay.bridgeKey)
  const sent = await a.sendMessage('general', 'propose a job')
  await b.reaches('message', sent.id, 1)
  b.ack(sent.id, 'consumed')
  await b.sync()
  await advance(c, 31_000, 1_000)
  await waitFor(() => store.getStatus('general')?.state === 'queued', 10_000, 'derived queued row')
  b.send({ type: 'card.create', card: card(c.now(), `c_${newUlid()}`) })
  await b.sync()
  expect(store.getStatus('general')?.state).not.toBe('queued')
  await b.close()
})
