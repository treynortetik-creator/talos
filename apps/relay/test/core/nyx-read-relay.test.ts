// The Memory view's read of Nyx through the REAL relay hub: a signed `nyx.read` goes to the Mac, and its `nyx.read_result` comes
// back to the asking socket and no other. Run against the real hub, not the testkit's fake, so a route the hub lacks is caught.
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('nyx read through the real relay', () => {
  it("nyx.read reaches the Mac, and the Mac's answer reaches only the asker", async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const other = await k.connectedApp()
    const pinned = { [app.device.deviceId]: app.device.publicJwk, [other.device.deviceId]: other.device.publicJwk }
    const bridge = await k.bridge({ pinnedDevices: pinned, autoReply: false }).connect()
    const ask = await app.sign({ ...mkFrame('nyx.read'), request_id: newUlid(), op: 'status' })
    app.send(ask)
    await bridge.expectFrame('nyx.read', (x) => x.id === ask.id, { direction: 'in' })
    bridge.send({ ...mkFrame('nyx.read_result'), request_id: ask.request_id, state: 'signed_in' })
    const got = await app.expectFrame('nyx.read_result', (x) => x.request_id === ask.request_id, { direction: 'in' })
    expect(got.state).toBe('signed_in')
    await expect(
      other.expectFrame('nyx.read_result', (x) => x.request_id === ask.request_id, { direction: 'in', timeoutMs: 300 }),
    ).rejects.toThrow()
  })
})
