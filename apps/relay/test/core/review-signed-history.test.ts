// Adversarial review of PR #54, relay part: the REAL relay hub (FakeApp in front, FakeBridge behind). "HOLDS" = the PR
// passes the probe; "FINDING" = fails on the PR head; "BY DESIGN" documents what the relay can still read or serve.
import { newUlid } from '@talos-app/protocol'
import { type FakeApp, fakeClock, mkFrame, sleep } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advance, kit } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const inFrames = (a: FakeApp) => a.rec.frames.filter((r) => r.direction === 'in').map((r) => r.raw)

async function world(opts: { clock?: ReturnType<typeof fakeClock> } = {}) {
  relay = await startTestRelay(opts.clock ? { clock: opts.clock } : {})
  const k = kit(relay)
  const app = await k.connectedApp()
  const other = await k.connectedApp()
  const bridge = await k
    .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
    .connect()
  return { relay, k, app, other, bridge }
}

describe('PR #54 review: relay hub', () => {
  // forwardError only routes a history error to the asker while the historyReqs entry is alive (HISTORY_REQ_TTL_MS = 2
  // min, pruned lazily). A slow Mac (read queue behind a long search, a laptop waking) answers after that: the error falls
  // through to the old path and is stored in the thread as "An action was rejected (sig_invalid): ..." for every device.
  // The PR's own claim is "never stored as a system message".
  it('FINDING: a Mac error for a history request that lands after the 2-minute TTL is stored as a thread message', async () => {
    const clock = fakeClock()
    const { app, bridge } = await world({ clock })
    const req = await app.sign({
      ...mkFrame('history.request', {}, clock.iso()),
      request_id: newUlid(),
      thread_id: 'general',
      around_id: `m_${newUlid()}`,
      limit: 50,
    })
    app.send(req)
    await bridge.expectFrame('history.request', (x) => x.request_id === req.request_id, { direction: 'in' })
    await advance(clock, 3 * 60_000)
    // any later history request prunes the expired entry
    const later = await app.sign({
      ...mkFrame('history.request', {}, clock.iso()),
      request_id: newUlid(),
      thread_id: 'general',
      around_id: `m_${newUlid()}`,
      limit: 50,
    })
    app.send(later)
    await bridge.expectFrame('history.request', (x) => x.request_id === later.request_id, { direction: 'in' })
    bridge.send(
      mkFrame('error', { ref: req.id, code: 'sig_invalid', message: 'That request was already used.' }) as never,
    )
    await sleep(300)
    const stored = inFrames(app).filter((f) => f.type === 'message.stored')
    expect(stored.map((f) => JSON.stringify(f))).toEqual([]) // on the PR head: "An action was rejected (sig_invalid): ..."
  })
})
