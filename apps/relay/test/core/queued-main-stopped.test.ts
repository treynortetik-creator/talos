// #1655: while the bridge reports Main stopped (health beat `main: 'stopped'`, the supervisor's run/main-state), a message nobody
// will read is not "Busy with another task": the relay derives no `queued` row, and the app says the agent is stopped. A bridge
// that reports nothing (an older one) keeps today's behaviour.
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const beat = (main?: string) => ({
  bridge: { version: 'test', started_at: new Date().toISOString() },
  ...(main ? { main } : {}),
  mod: { state: 'absent', last_seen: null, expected: false },
  tts: false,
  sqlite: { fts5: true },
})

async function sendUnseen(main: string | undefined) {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const a = await kit(relay).connectedApp()
  const b = await silentBridge(relay, relay.bridgeKey)
  if (main) b.send({ type: 'health.beat', beat: beat(main) })
  await b.sync()
  const sent = await a.sendMessage('general', 'are you there')
  await b.reaches('message', sent.id, 1)
  b.ack(sent.id, 'consumed')
  await b.sync()
  await advance(c, 31_000, 1_000)
  return b
}

it('Main reported stopped: no derived "Busy with another task" row after 30 s', async () => {
  const b = await sendUnseen('stopped')
  expect(relay?.runtime.store.getStatus('general')?.state).not.toBe('queued')
  await b.close()
})

it('a bridge that reports nothing keeps the derived queued row', async () => {
  const b = await sendUnseen(undefined)
  await waitFor(() => relay?.runtime.store.getStatus('general')?.state === 'queued', 10_000, 'derived queued row')
  await b.close()
})
