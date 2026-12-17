import { composePermissionCard, newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { HISTORY_SCAN_CAP } from '../../src/core/hub-history.ts'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

let relay: TestRelay
beforeEach(async () => {
  relay = await startTestRelay()
})
afterEach(async () => {
  await relay.stop()
})

it(
  'scroll-back with the Mac away never answers an empty page with has_more, which the app can only ask again unchanged',
  async () => {
    const k = kit(relay)
    const app = await k.connectedApp()
    for (let i = 0; i < HISTORY_SCAN_CAP + 60; i++) {
      const card = composePermissionCard({
        request: { request_id: 'abcde', tool_name: 'Read', description: 'Read a file', input_preview: '/a.txt' },
        card_id: `c_${newUlid()}`,
        thread_id: 'general',
        now: Date.now(),
        client_version: '2.1.234',
      })
      relay.runtime.store.appendEvent({
        frame: { type: 'card.create', id: newUlid(), card },
        audience: 'app',
        threadId: 'general',
      })
    }
    const req = await app.sign({
      ...mkFrame('history.request'),
      request_id: newUlid(),
      thread_id: 'general',
      limit: 50,
    })
    app.send(req)
    const res = await app.expectFrame('history.page', (f) => f.request_id === req.request_id)
    const messages = res.messages as unknown[]
    // A page with no row must not say more follows; saying the Mac is away keeps the button for its return.
    expect(messages.length === 0 && res.has_more).toBe(false)
    expect(res.unavailable).toBe('mac_offline')
  },
  t(60_000),
)
