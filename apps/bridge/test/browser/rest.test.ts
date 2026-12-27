// What the bridge rests to free memory before an app update (#2115): its browser, closed politely for a while, and the threads without a
// terminal. Never what the owner looks at or is asked about. A stand-in keeper: no Chrome runs.
import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { BROWSER_REST_MS, createBrowserService } from '../../src/browser/wiring.ts'
import type { BridgeContext } from '../../src/context.ts'
import { createLogger } from '../../src/log.ts'
import { ownerIsAsked, restThreads } from '../../src/memory-rest.ts'
import { takeRest } from '../../src/worker/files.ts'
import { tempHome } from '../helpers.ts'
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

test('a thread that waits for the owner is named and not asked to park; the others are', () => {
  const home = tempHome()
  const threads = ['asks', 'rests'].map((id) => ({ id, kind: 'topic', session: 'dedicated', runtime: 'sdk' }))
  const config = { default_thread: 'general', dedicated: { enabled: true }, threads }
  writeFileSync(join(home, 'config.json'), JSON.stringify(config))
  new Database(join(home, 'history.sqlite')).run('CREATE TABLE cards (id, thread_id, state)')
  const clock = fakeClock()
  const ctx = {
    clock,
    paths: { home },
    config: { config },
    ledger: { list: () => [] },
    permission: { pendingFor: (id: string) => id === 'asks' },
  } as unknown as BridgeContext
  expect(ownerIsAsked(ctx)).toBe(true)
  expect(restThreads(ctx)).toEqual(['asks'])
  expect(['asks', 'rests'].map((id) => takeRest(home, id, clock.now()))).toEqual([false, true])
})
