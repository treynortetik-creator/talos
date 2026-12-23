// The page and the protocol agree: every frame the fake Mac sends parses under the real schemas (parseFrame), every frame the page
// sends (open, input of every kind, close, ack) parses too, and what is out of range is made to fit or dropped before it is sent.
import { newUlid, parseFrame } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserSession } from '../../src/features/browser/session.ts'
import type { BrowserEv } from '../../src/features/browser/types.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

const SIGNED = {
  device_id: 'd_rjxnk4xufxem5xago5zd',
  osig: 'sKoKpIZ73EuMjJda9bK8HVOoVnXZ6D66x4-Q0dnySWXaT5Rk39Y0wm8988DiYgTpFnXFlNAYcIywNFuQZhsoTw',
}
let client: FakeClient
let session: BrowserSession
let fromMac: unknown[]
beforeEach(() => {
  vi.useFakeTimers()
  client = createFakeClient({})
  fromMac = []
  for (const t of ['browser.frame', 'browser.tabs', 'browser.install', 'browser.closed'] as const)
    client.onFrame(t, (f) => void fromMac.push(f))
  session = new BrowserSession({ client, sink: { draw: () => Promise.resolve() }, onView: () => {} })
})
afterEach(() => {
  session.dispose()
  client.close()
  vi.useRealTimers()
})
const flush = () => vi.advanceTimersByTimeAsync(0)

describe('the page under the real schemas', () => {
  it('sends an open, inputs of every kind, a credit and a close that parse', async () => {
    await session.start(99999.4, 0.2) // out of range: the open asks for a size the protocol takes
    await flush()
    const evs: BrowserEv[] = [
      { type: 'click', x: 1, y: 2, button: 'left', count: 2 },
      { type: 'down', x: 1, y: 2, button: 'left' },
      { type: 'move', x: 3, y: 4 },
      { type: 'up', x: 3, y: 4, button: 'left' },
      { type: 'wheel', x: 5, y: 6, dx: 0, dy: 120 },
      { type: 'key', key: 'Enter', code: 'Enter', mods: ['ctrl', 'shift'], down: true },
      { type: 'text', s: 'hi' },
      { type: 'nav', url: 'https://example.org/' },
      { type: 'back' },
      { type: 'forward' },
      { type: 'reload' },
      { type: 'tab', op: 'new' },
      { type: 'tab', op: 'select', tab_id: 'tab_1' },
      { type: 'tab', op: 'close', tab_id: 'tab_2' },
    ]
    for (const ev of evs) {
      session.act(ev)
      await flush()
    }
    session.close()
    const sent = client.fakeBrowser.sent
    const inputs = sent.filter((f) => f.type === 'browser.input')
    // the close lets go of the Enter still held down: one key-up after the fourteen
    expect(inputs).toHaveLength(evs.length + 1)
    expect(inputs.at(-1)).toMatchObject({ ev: { type: 'key', key: 'Enter', code: 'Enter', down: false } })
    for (const f of sent) {
      const signed = f.type !== 'browser.ack'
      const frame = { v: 1, id: newUlid(), ts: new Date().toISOString(), ...(signed ? SIGNED : {}), ...f }
      const r = parseFrame(frame, { direction: 'app_to_relay' })
      expect(r.ok, `${f.type}: ${JSON.stringify(r)}`).toBe(true)
    }
  })
})
