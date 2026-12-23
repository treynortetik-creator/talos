// gate-reads: apps/relay/src/session/index.ts
import { waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { kit, silentBridge } from './helpers.ts'

vi.setConfig({ testTimeout: 20_000 })
let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const at = new Date().toISOString()
const sessions = [
  {
    id: 'bg_sample_1',
    kind: 'background',
    title: 'Run the test suite',
    status: 'working',
    thread_id: 'general',
    output: 'available',
    updated_at: at,
  },
]

describe('session.list through the real relay', () => {
  it('reaches an open app, and rides in the ready of an app that connects later', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const open = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    b.send({ type: 'session.list', sessions, at })
    await open.expectFrame('session.list', undefined, { timeoutMs: 10_000 })
    const got = open.rec.of('session.list', 'in')[0] as Record<string, unknown> | undefined
    expect(got?.sessions).toEqual(sessions)
    expect(got?.at).toBe(at)
    await b.sync()
    const late = await k.connectedApp()
    const ready = late.rec.of('ready', 'in')[0] as Record<string, unknown>
    expect(ready.session_list).toEqual(sessions)
  })

  it('is forgotten when the Mac drops: a later app is never shown a "working" row from a Mac that is away', async () => {
    relay = await startTestRelay()
    const k = kit(relay)
    const b = await silentBridge(relay, relay.bridgeKey)
    b.send({ type: 'session.list', sessions, at })
    await b.sync()
    await b.close()
    await waitFor(() => !relay?.runtime.hub.bridgeOnline(), 10_000, 'bridge offline')
    const late = await k.connectedApp()
    const ready = late.rec.of('ready', 'in')[0] as Record<string, unknown>
    expect(ready.session_list).toBeUndefined()
  })
})
