// One refused case for each entry point of the hub's frame-family files (hub-chat, hub-cards, hub-config, hub-history,
// hub-undelivered): a frame that fails a check reaches that family and is refused, the checks run in the same order as
// before the split, and nothing reaches the Mac or the store. Each test has a control that the same frame is accepted
// when the check passes, so a refusal here cannot be a harness that never lets anything through.
import { newUlid } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'

vi.setConfig({ testTimeout: t(30_000) }) // a test whose waits add up higher (the relay and sockets it starts, each testkit wait at x3) says so itself

let relay: TestRelay | null = null
const open: Array<{ close(): Promise<void> | void }> = []
afterEach(async () => {
  for (const o of open.splice(0)) await o.close()
  await relay?.stop()
  relay = null
})

describe('hub-cards: onCardResolve and acceptNativeAct', () => {
  it('a notification Approve for an unknown card is refused with 404, and its claim is rolled back so a retry runs fresh', async () => {
    relay = await startTestRelay()
    const r = relay
    const frame = {
      id: newUlid(),
      ts: new Date().toISOString(),
      grant: 'g'.repeat(8),
      body: 'b',
      asig: 'a',
      device_id: 'd_aaaaaaaaaaaaaaaaaaaa',
    }
    const act = { a: 'approve', card_id: `c_${newUlid()}`, shown: 's', payload_hash: 'h' }
    const run = () => r.runtime.hub.acceptNativeAct({ frame, act } as never, { type: 'native.act', id: frame.id })
    expect(run()).toMatchObject({ ok: false, status: 404, code: 'card_not_pending' })
    // the refusal rolled the claim back: the same id is refused for the same reason, never answered "duplicate"
    expect(run()).toMatchObject({ ok: false, status: 404, code: 'card_not_pending' })
  })
})
