import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTestRelay, type TestRelay } from './harness.ts'
import { advanceHeard, kit, silentBridge, sub } from './helpers.ts'

vi.setConfig({ testTimeout: t(30_000) }) // the waits of one test add up past 20 s at the default budgets

let relay: TestRelay | null = null
afterEach(async () => {
  await relay?.stop()
  relay = null
})

const clock = () => fakeClock(new Date().toISOString())

// Waits are on observable state, never a bare sleep before a positive assertion: under load (many agents, load avg 15+)
// a frame or a push can take far longer than 60 ms, and the fake clock only moves when a test advances it.
const WAIT_MS = 10_000
const pushes = (n: number) => waitFor(() => (relay as TestRelay).transport.sent.length >= n, WAIT_MS, `${n} push(es)`)

describe('durable outbox', () => {
  it('retries until delivered, then redelivers on reconnect until consumed', async () => {
    const c = clock()
    relay = await startTestRelay({ clock: c })
    const k = kit(relay)
    const a = await k.connectedApp()
    const b = await silentBridge(relay, relay.bridgeKey)
    const sent = await a.sendMessage('general', 'are you there')
    await b.reaches('message', sent.id, 1)
    c.advance(5_000)
    await b.reaches('message', sent.id, 2)
    b.ack(sent.id, 'delivered') // it has the frame: no more timed resends, but it stays buffered until consumed
    await b.sync() // the relay has handled the ack before the clock moves
    await advanceHeard(c, 300_000, [relay])
    await b.sync()
    expect(b.count('message', sent.id)).toBe(2)
    await b.close()
    const again = await silentBridge(relay, relay.bridgeKey)
    await again.reaches('message', sent.id, 1)
    expect(again.count('message', sent.id)).toBe(1) // delivered-but-unconsumed comes back on hello
    again.ack(sent.id, 'consumed')
    await again.sync()
    await again.close()
    const last = await silentBridge(relay, relay.bridgeKey)
    await last.sync()
    expect(last.count('message', sent.id)).toBe(0)
  })
})

describe('push rules', () => {
  async function setup() {
    const c = clock()
    c.set(Date.parse('2026-10-28T15:00:00Z'))
    relay = await startTestRelay({ clock: c })
    relay.runtime.store.putSub(sub())
    const k = kit(relay)
    const app = await k.connectedApp({ visible: false })
    const bridge = await k.bridge().connect()
    return { c, k, app, bridge }
  }

  it('a secret in a reply never reaches the push (a password line, through the real hub)', async () => {
    const { app, bridge } = await setup()
    bridge.reply('general', 'the launch code: password=hunter2 ok')
    await app.expectFrame('reply')
    await pushes(1)
    expect(JSON.stringify((relay as TestRelay).transport.sent)).not.toContain('hunter2')
  })
})
