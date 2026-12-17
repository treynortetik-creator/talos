// #1786: while the bridge reports that Claude cannot be reached (health beat `main: 'api_unreachable'`, from the supervisor's
// run/main-state), the derived `queued` row says so in plain words instead of "Busy with another task". A change in the beat
// after the row exists rewrites the row's words.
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
const label = () => relay?.runtime.store.getStatus('general')?.label

it('the words are plain and never "Busy"', () => {
  expect(API_UNREACHABLE_LABEL.length).toBeLessThanOrEqual(80)
  expect(API_UNREACHABLE_LABEL).toMatch(/reach Claude/)
  expect(API_UNREACHABLE_LABEL).not.toMatch(/busy/i)
})

it('Claude unreachable at the 30 s: the queued row says so', async () => {
  const b = await sendUnseen('api_unreachable')
  await waitFor(() => relay?.runtime.store.getStatus('general')?.state === 'queued', 10_000, 'derived queued row')
  expect(label()).toBe(API_UNREACHABLE_LABEL)
  await b.close()
})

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
