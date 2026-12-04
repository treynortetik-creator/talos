// Settings, Voice on this Mac through the REAL relay hub: a signed `voice.local` goes to the Mac and its `voice.local_result`
// comes back to the asking socket (the hub-bridge-frames switch has a case for it: test/core/files-sent-relay.test.ts keeps that
// list in step with the protocol).
import { newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { afterEach, describe, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

describe('voice.local through the real relay', () => {
  it("reaches the Mac, and the Mac's status reaches the asker", async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const pinned = { [app.device.deviceId]: app.device.publicJwk }
    const bridge = await k.bridge({ pinnedDevices: pinned, autoReply: false }).connect()
    const ask = await app.sign({ ...mkFrame('voice.local'), request_id: newUlid(), action: 'status' })
    app.send(ask)
    await bridge.expectFrame('voice.local', (x) => x.id === ask.id, { direction: 'in' })
    bridge.send({
      ...mkFrame('voice.local_result'),
      request_id: ask.request_id,
      phase: 'not_installed',
      engine: 'auto',
      voice: 'af_heart',
      using: 'say',
      has_command: false,
      need_mb: 1000,
      free_mb: 5000,
    })
    await app.expectFrame('voice.local_result', (x) => x.request_id === ask.request_id, { direction: 'in' })
  })
})
