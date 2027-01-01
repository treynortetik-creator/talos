// A Mac that was away: frames wait at the relay with the time it got them, and the bridge reads them in one burst when it starts.
import { fakeClock } from '@talos-app/testkit'
import { type Harness, startHarness } from './helpers.ts'

export async function offlineQueue() {
  const clock = fakeClock(new Date().toISOString())
  const h: Harness = await startHarness({ startBridge: false, clock })
  const old = new Date(clock.now() - 20 * 60_000).toISOString()
  const queue = async (text: string, seq: number, extra: Record<string, unknown> = {}, receivedAt = old) => {
    const f = await h.app.buildMessage('general', text, extra)
    h.relay.sendToBridge({ ...f, relay: { seq, received_at: receivedAt } })
    return f
  }
  // The replay after `ready` is one burst that ends when no frame has come for a settle window, which never closes by itself on the
  // fake clock: wait until the bridge has acked EVERY frame (`delivered` = collected), then step past the window.
  const settle = async (frames: Array<{ id?: unknown }>) => {
    for (const f of frames)
      await h.relay.expectFrame('ack', (a) => a.ref === f.id && a.stage === 'delivered', { direction: 'from_bridge' })
    clock.advance(1000)
    await h.bridge.inbound?.idle()
  }
  return { h, clock, queue, settle }
}
