// #1655: while the bridge reports Main stopped (health beat `main: 'stopped'`, the supervisor's run/main-state), a message nobody
// will read is not "Busy with another task": the relay derives no `queued` row, and the app says the agent is stopped. A bridge
// that reports nothing (an older one) keeps today's behaviour.
// The last case (#1786): while Claude cannot be reached, the same row says so instead of "Busy with another task".

import { API_UNREACHABLE_LABEL } from '@talos-app/protocol'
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

const label = () => relay?.runtime.store.getStatus('general')?.label

it(
  'the beat says so after the row exists: the row is rewritten, and back again when Claude is reachable',
  async () => {
    const b = await sendUnseen('running')
    await waitFor(() => relay?.runtime.store.getStatus('general')?.state === 'queued', 10_000, 'derived queued row')
    expect(label()).toBe('Busy with another task')
    b.send({ type: 'health.beat', beat: beat('api_unreachable') })
    await waitFor(() => label() === API_UNREACHABLE_LABEL, 10_000, 'row rewritten')
    b.send({ type: 'health.beat', beat: beat('running') })
    await waitFor(() => label() === 'Busy with another task', 10_000, 'row back to busy')
    await b.close()
  },
  t(100_000),
)
