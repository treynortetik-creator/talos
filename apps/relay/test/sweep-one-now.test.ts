import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './core/harness.ts'
import { kit } from './core/helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
const DAY = 86_400_000
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

it('a message whose 7 days end between the report pass and the retention delete still gets its not_delivered receipt (#1613)', async () => {
  const c = fakeClock(new Date().toISOString())
  relay = await startTestRelay({ clock: c })
  const r = relay
  const app = await kit(r).connectedApp({ visible: false })
  const sent = await app.sendMessage('general', 'are you there')
  await app.expectFrame('ack', (f) => f.ref === sent.id)
  const store = r.runtime.store
  const created = store.outboxRow(String(sent.id))!.created_at
  c.set(created + 7 * DAY - 5)
  const hub = r.runtime.hub as unknown as { warnDeadMac: () => void }
  const orig = hub.warnDeadMac.bind(hub)
  hub.warnDeadMac = () => {
    orig()
    c.set(c.now() + 10)
  }
  r.runtime.hub.sweep()
  const row = store.outboxRow(String(sent.id))
  const receipt = store.getMeta(String(sent.client_msg_id)).receipt
  expect({ stillQueued: row !== undefined, receipt }).not.toEqual({ stillQueued: false, receipt: undefined })
})
