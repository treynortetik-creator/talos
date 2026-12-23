// #2072: the derived `queued` row comes at 30 s unseen, but while the bridge's beat says Claude cannot be reached the owner should
// not wait for it: the moment the beat flips to `api_unreachable`, every message still inside its 30 s and still unseen gets its row,
// worded with API_UNREACHABLE_LABEL. A busy (or any other) beat keeps the 30 s rule.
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

async function rig(first = 'running') {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const store = relay.runtime.store
  const a = await kit(relay).connectedApp()
  const b = await silentBridge(relay, relay.bridgeKey)
  b.send({ type: 'health.beat', beat: beat(first) })
  await b.sync()
  const sent = await a.sendMessage('general', 'are you there')
  await b.reaches('message', sent.id, 1)
  b.ack(sent.id, 'consumed')
  await b.sync()
  const row = () => store.getStatus('general')
  return { c, a, b, sent, row }
}

it('the beat says api_unreachable at 21 s: the queued row with the API label comes then, not at 30 s', async () => {
  const { c, a, b, row } = await rig()
  await advance(c, 21_000, 1_000)
  expect(row()?.state).not.toBe('queued')
  b.send({ type: 'health.beat', beat: beat('api_unreachable') })
  await a.expectFrame('status', (f) => f.thread_id === 'general' && f.state === 'queued')
  expect(row()?.state).toBe('queued')
  expect(row()?.label).toBe(API_UNREACHABLE_LABEL)
  expect(row()?.derived).toBe(true)
  // the 30 s timer was dropped: nothing rewrites the row at 30 s
  await advance(c, 10_000, 1_000)
  expect(row()?.label).toBe(API_UNREACHABLE_LABEL)
  await b.close()
})

it('the beat back to reachable inside the 30 s takes the early row away: no busy row at 24 s (#2072)', async () => {
  const { c, a, b, row } = await rig()
  await advance(c, 19_000, 1_000)
  b.send({ type: 'health.beat', beat: beat('api_unreachable') })
  await waitFor(() => row()?.state === 'queued', 10_000, 'early row')
  await advance(c, 5_000, 1_000)
  b.send({ type: 'health.beat', beat: beat('running') })
  await a.expectFrame('status', (f) => f.thread_id === 'general' && f.state === 'idle')
  expect(row()?.state).not.toBe('queued')
  await b.close()
})
