import { expect, test } from 'bun:test'
import { fakeClock } from '@talos-app/testkit'
import { BROWSER_REST_MS, createBrowserService } from '../../src/browser/wiring.ts'
import type { BridgeContext } from '../../src/context.ts'
import { createLogger } from '../../src/log.ts'
import { DEVICE, vid } from './rig.ts'

function setup() {
  const clock = fakeClock()
  const calls: string[] = []
  const keeper = {
    reachable: true,
    wsUrl: null as string | null,
    start: () => void calls.push('start'),
    stop: async () => void calls.push('stop'),
    close: async () => void calls.push('close'),
    onChange: () => {},
  }
  const ctx = {
    clock,
    log: createLogger(null, 'debug', () => {}),
    transport: { sendEphemeral: () => true },
    devices: { pinnedKey: () => 'k' },
  } as unknown as BridgeContext
  const service = createBrowserService(ctx, {} as never, { keeper })
  if (!service) throw new Error('no browser service')
  calls.length = 0
  return { clock, calls, service }
}

test('the browser is closed for a while, and started again once: by the clock, a message or a look at it', async () => {
  for (const by of ['clock', 'message', 'look']) {
    const r = setup()
    expect(await r.service.rest()).toBe(true)
    r.clock.advance(BROWSER_REST_MS - 1)
    expect(r.calls).toEqual(['close'])
    if (by === 'message') r.service.wake()
    if (by === 'look') void r.service.open({ view_id: vid(), max_w: 800, max_h: 600 }, DEVICE)
    r.clock.advance(1)
    expect([by, ...r.calls]).toEqual([by, 'close', 'start'])
  }
})

test('a browser the owner is looking at is not closed', async () => {
  const r = setup()
  void r.service.open({ view_id: vid(), max_w: 800, max_h: 600 }, DEVICE)
  expect(await r.service.rest()).toBe(false)
  expect(r.calls).toEqual([])
})
