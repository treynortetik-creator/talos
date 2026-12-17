import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from '../core/harness.ts'
import { kit } from '../core/helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
const DAY = 86_400_000
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

it('with BUFFER_DAYS=30, resending a message 9 days later is acked as the same message, not refused as a failed write', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c, env: { BUFFER_DAYS: '30' } })
  const r = relay
  const app = await kit(r).connectedApp({ visible: false })
  const sent = await app.sendMessage('general', 'are you there')
  const first = await app.expectFrame('ack', (f) => f.ref === sent.id)
  c.set(c.now() + 9 * DAY)
  r.runtime.hub.sweep()
  expect(r.runtime.store.outboxRow(String(sent.id))).toBeDefined()
  app.send(sent)
  const answer = await Promise.race([
    app.expectFrame('ack', (f) => f.ref === sent.id && f !== first).then(() => 'ack'),
    app.expectFrame('error', (f) => f.ref === sent.id).then((f) => `error ${f.code}: ${f.message}`),
  ])
  expect(answer).toBe('ack')
})

it('with BUFFER_DAYS=30, resending a config patch 9 days later is acked with the original seq', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c, env: { BUFFER_DAYS: '30' } })
  const r = relay
  const app = await kit(r).connectedApp({ visible: false })
  const sent = await app.sendConfigPatch(0, { theme: 'dark' })
  const first = await app.expectFrame('ack', (f) => f.ref === sent.id)
  c.set(c.now() + 9 * DAY)
  r.runtime.hub.sweep()
  app.send(sent)
  const again = await Promise.race([
    app.expectFrame('ack', (f) => f.ref === sent.id && f !== first).then((f) => `ack ${f.seq}`),
    app.expectFrame('error', (f) => f.ref === sent.id).then((f) => `error ${f.code}: ${f.message}`),
  ])
  expect(again).toBe(`ack ${first.seq}`)
})
