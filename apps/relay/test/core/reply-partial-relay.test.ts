// The agent's reply as it is being written (protocol reply.partial) crosses the relay as an ephemeral frame: sent live, only to a visible
// app whose hello listed reply-partial/1, never stored, counted, pushed or replayed.
import { REPLY_PARTIAL_FEATURE } from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const partial = (text: string) => ({
  type: 'reply.partial' as const,
  thread_id: 'general',
  key: 'toolu_01',
  text,
  state: 'writing' as const,
})
const FEATURE = { features: [REPLY_PARTIAL_FEATURE] }
const count = (a: { rec: { frames: Array<{ raw: Record<string, unknown> }> } }) =>
  a.rec.frames.filter((r) => r.raw.type === 'reply.partial').length

describe('reply.partial through the relay', () => {
  it('goes live to a visible app that listed the feature, not to one that did not, not to a hidden one', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-22T12:00:00.000Z') })
    const k = kit(relay)
    const withIt = await k.connectedApp({ visible: true, ...FEATURE })
    const without = await k.connectedApp({ visible: true })
    const hidden = await k.connectedApp({ visible: false, ...FEATURE })
    const bridge = await k
      .bridge({
        pinnedDevices: {
          [withIt.device.deviceId]: withIt.device.publicJwk,
          [without.device.deviceId]: without.device.publicJwk,
          [hidden.device.deviceId]: hidden.device.publicJwk,
        },
        autoReply: false,
      })
      .connect()
    bridge.send(partial('Half of an ans'))
    const got = await withIt.expectFrame('reply.partial', (f) => f.thread_id === 'general')
    expect(got.text).toBe('Half of an ans')
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window: the other apps are sent nothing
    expect(count(without)).toBe(0)
    expect(count(hidden)).toBe(0)
    // `gone` also reaches a hidden app that listed the feature: it may hold an old row
    bridge.send({ ...partial(''), state: 'gone' as const })
    await hidden.expectFrame('reply.partial', (f) => f.state === 'gone')
    await withIt.expectFrame('reply.partial', (f) => f.state === 'gone')
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window: the other app is sent nothing
    expect(count(without)).toBe(0)
  })

  it('is not kept: an app that connects afterwards is sent nothing, in catch-up or otherwise', async () => {
    relay = await startTestRelay({ clock: fakeClock('2026-12-22T12:00:00.000Z') })
    const k = kit(relay)
    const first = await k.connectedApp({ visible: true, ...FEATURE })
    const bridge = await k
      .bridge({ pinnedDevices: { [first.device.deviceId]: first.device.publicJwk }, autoReply: false })
      .connect()
    bridge.send(partial('Half'))
    await first.expectFrame('reply.partial', (f) => f.text === 'Half')
    const later = await k.connectedApp({ deviceKey: first.device, visible: true, lastSeq: 0, ...FEATURE })
    await new Promise((r) => setTimeout(r, t(300))) // timing-ok: negative window
    expect(count(later)).toBe(0)
    expect(first.rec.frames.find((r) => r.raw.type === 'reply.partial')?.raw.relay).toBeUndefined() // no seq: not stored
  })
})
