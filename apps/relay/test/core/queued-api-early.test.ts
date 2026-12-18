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

it('with no unreachable beat the row still comes only at 30 s, with the busy label', async () => {
  const { c, b, row } = await rig()
  await advance(c, 21_000, 1_000)
  b.send({ type: 'health.beat', beat: beat('busy') })
  await b.sync()
  await advance(c, 5_000, 1_000)
  expect(row()?.state).not.toBe('queued')
  await advance(c, 5_000, 1_000)
  await waitFor(() => row()?.state === 'queued', 10_000, 'derived queued row')
  expect(row()?.label).toBe('Busy with another task')
  await b.close()
})

it('a message already seen by then gets no row', async () => {
  const { c, a, b, sent, row } = await rig()
  await advance(c, 10_000, 1_000)
  b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' })
  await a.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen')
  await advance(c, 11_000, 1_000)
  b.send({ type: 'health.beat', beat: beat('api_unreachable') })
  await b.sync()
  expect(row()?.state).not.toBe('queued')
  await b.close()
})

it('a seen after the early row clears it as before', async () => {
  const { c, a, b, sent, row } = await rig()
  await advance(c, 21_000, 1_000)
  b.send({ type: 'health.beat', beat: beat('api_unreachable') })
  await waitFor(() => row()?.state === 'queued', 10_000, 'early row')
  b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' })
  await a.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen')
  await b.sync()
  expect(row()?.state).not.toBe('queued')
  await b.close()
})

it('a send made after the beat already says api_unreachable gets its row within the short grace, not at 30 s (#2072)', async () => {
  const { c, a, b, row } = await rig('api_unreachable')
  await advance(c, 2_000, 500)
  expect(row()?.state).not.toBe('queued')
  await advance(c, 2_000, 500)
  await a.expectFrame('status', (f) => f.thread_id === 'general' && f.state === 'queued')
  expect(row()?.label).toBe(API_UNREACHABLE_LABEL)
  expect(row()?.derived).toBe(true)
  await b.close()
})

it('a send after the flip that Main sees inside the grace gets no row (#2072)', async () => {
  const { c, a, b, sent, row } = await rig('api_unreachable')
  await advance(c, 1_000, 500)
  b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' })
  await a.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen')
  await advance(c, 5_000, 500)
  expect(row()?.state).not.toBe('queued')
  await b.close()
})

it('a send in the grace when the beat clears keeps the 30 s rule: busy only at 30 s (#2072)', async () => {
  const { c, b, row } = await rig('api_unreachable')
  await advance(c, 1_000, 500)
  b.send({ type: 'health.beat', beat: beat('running') })
  await b.sync()
  await advance(c, 10_000, 500)
  expect(row()?.state).not.toBe('queued')
  await advance(c, 20_000, 500)
  await waitFor(() => row()?.state === 'queued', 10_000, 'busy row at 30 s')
  expect(row()?.label).toBe('Busy with another task')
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

it(
  'after the early row went back, a message still unseen gets the busy row at its 30 s, not before (#2072)',
  async () => {
    const { c, b, row } = await rig()
    await advance(c, 19_000, 1_000)
    b.send({ type: 'health.beat', beat: beat('api_unreachable') })
    await waitFor(() => row()?.state === 'queued', 10_000, 'early row')
    await advance(c, 5_000, 1_000)
    b.send({ type: 'health.beat', beat: beat('running') })
    await waitFor(() => row()?.state !== 'queued', 10_000, 'row back to idle')
    await advance(c, 5_000, 1_000)
    expect(row()?.state).not.toBe('queued')
    await advance(c, 3_000, 500)
    await waitFor(() => row()?.state === 'queued', 10_000, 'busy row at 30 s')
    expect(row()?.label).toBe('Busy with another task')
    await b.close()
  },
  t(100_000),
)

it(
  'after the early row went back, a message seen at 26 s never gets a row (#2072)',
  async () => {
    const { c, a, b, sent, row } = await rig()
    await advance(c, 19_000, 1_000)
    b.send({ type: 'health.beat', beat: beat('api_unreachable') })
    await waitFor(() => row()?.state === 'queued', 10_000, 'early row')
    await advance(c, 5_000, 1_000)
    b.send({ type: 'health.beat', beat: beat('running') })
    await waitFor(() => row()?.state !== 'queued', 10_000, 'row back to idle')
    await advance(c, 2_000, 1_000)
    b.send({ type: 'receipt', message_id: sent.client_msg_id, state: 'seen' })
    await a.expectFrame('receipt', (f) => f.message_id === sent.client_msg_id && f.state === 'seen')
    await advance(c, 10_000, 1_000)
    expect(row()?.state).not.toBe('queued')
    await b.close()
  },
  t(70_000),
)

it(
  'an early row older than 30 s stays and is only relabelled busy when the beat clears (#2072)',
  async () => {
    const { c, b, row } = await rig()
    await advance(c, 19_000, 1_000)
    b.send({ type: 'health.beat', beat: beat('api_unreachable') })
    await waitFor(() => row()?.state === 'queued', 10_000, 'early row')
    await advance(c, 15_000, 1_000)
    b.send({ type: 'health.beat', beat: beat('running') })
    await waitFor(() => row()?.label === 'Busy with another task', 10_000, 'relabelled')
    expect(row()?.state).toBe('queued')
    await b.close()
  },
  t(70_000),
)
