// gate-reads: apps/relay/src/core/hub-app-frames.ts
// "Behind the curtain" through the REAL relay hub: a signed `thread.trace.request` from the paired own app reaches the Mac, and the answer
// comes back to the asking socket only. The request had no case in the hub's app-frame switch, so the real relay dropped it while the
// testkit's fake passed it on (found by frame-table-fake-vs-real). The last test keeps the switch and the protocol's list of signed reads
// in step, so the next new read cannot be dropped the same way.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeviceKey, newUlid, signOwnerFrame, V2_READ_OWNER_FRAME_TYPES } from '@talos-app/protocol'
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

const ask = (
  app: { sign(f: Record<string, unknown>): Promise<Record<string, unknown>> },
  extra: Record<string, unknown> = {},
) =>
  app.sign({
    ...mkFrame('thread.trace.request'),
    request_id: newUlid(),
    thread_id: 'general',
    after_seq: 0,
    limit: 50,
    ...extra,
  })

describe('thread.trace.request through the real relay', () => {
  it('reaches the Mac from the paired own app, and the answer reaches that socket only', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    const other = await k.connectedApp()
    const bridge = await k
      .bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false })
      .connect()
    const f = await ask(app, { before_seq: 0, live: true })
    app.send(f)
    await bridge.expectFrame('thread.trace.request', (x) => x.id === f.id, { direction: 'in' })
    bridge.send({
      ...mkFrame('thread.trace.response'),
      request_id: f.request_id,
      thread_id: 'general',
      events: [],
      next_seq: 0,
      has_more: false,
    })
    await app.expectFrame('thread.trace.response', (x) => x.request_id === f.request_id, { direction: 'in' })
    expect(other.rec.frames.some((r) => r.direction === 'in' && r.raw.type === 'thread.trace.response')).toBe(false)
  })

  it('from a device the Mac has not pinned it is refused exactly as another signed read is (the Mac checks the pin)', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const app = await k.connectedApp()
    await k.bridge({ pinnedDevices: { [app.device.deviceId]: app.device.publicJwk }, autoReply: false }).connect()
    const stranger = await createDeviceKey()
    const signed = (type: string, body: Record<string, unknown>) =>
      signOwnerFrame(
        { ...mkFrame(type), request_id: newUlid(), ...body, device_id: stranger.deviceId },
        stranger.privateKey,
      )
    const trace = await signed('thread.trace.request', { thread_id: 'general', after_seq: 0, limit: 50 })
    const memory = await signed('memory.tree', { root_id: null, path: '', cursor: null })
    app.send(trace)
    app.send(memory)
    const refusedTrace = await app.expectFrame('error', (x) => x.ref === trace.id, { direction: 'in' })
    const refusedMemory = await app.expectFrame('error', (x) => x.ref === memory.id, { direction: 'in' })
    expect(refusedTrace.code).toBe(refusedMemory.code)
    expect(refusedTrace.code).toBe('device_not_pinned')
  })
})

describe('the hub passes on every signed read the protocol lists (V2_READ_OWNER_FRAME_TYPES)', () => {
  it('each one is a case in the app-frame switch that reaches the ephemeral router', () => {
    const src = readFileSync(join(__dirname, '../../src/core/hub-app-frames.ts'), 'utf8')
    // every run of cases that checks the device and then goes to the router; between the two only "this app is too old for it" may stand
    const blocks = src.matchAll(
      /((?:\s*(?:\/\/[^\n]*)?\s*case '[^']+':)+)\s*if \(!this\.ownerDeviceOk\(a, frame\.device_id, frame\.id\)\) return\s*(?:if \(!a\.\w+\)\s*return this\.appError\([^\n]*\)\s*)?return this\.ephemeral\.onRequest/g,
    )
    const routed = new Set([...blocks].flatMap((b) => [...(b[1] ?? '').matchAll(/case '([^']+)':/g)].map((m) => m[1])))
    for (const t of V2_READ_OWNER_FRAME_TYPES) expect(routed.has(t), `${t} has no case in hub-app-frames.ts`).toBe(true)
  })
})
