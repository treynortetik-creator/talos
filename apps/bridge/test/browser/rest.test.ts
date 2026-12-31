import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { fakeClock } from '@talos-app/testkit'
import { hubSockBeside, wakeForTool } from '../../src/browser/tool-wake.ts'
import { BROWSER_REST_MS, BROWSER_REST_ROOMY_MS, createBrowserService } from '../../src/browser/wiring.ts'
import { paths } from '../../src/config.ts'
import type { BridgeContext } from '../../src/context.ts'
import { HubServer } from '../../src/hub/server.ts'
import { createLogger } from '../../src/log.ts'
import { testTempDir } from '../temp-dirs.ts'
import { DEVICE, until, vid } from './rig.ts'

function setup(gb = 16) {
  const clock = fakeClock()
  const calls: string[] = []
  const keeper = {
    ...{ reachable: false, wsUrl: null, stop: async () => {}, onChange: () => {} },
    start: () => void calls.push('start'),
    close: async () => {
      keeper.reachable = false
      calls.push('close')
    },
  }
  const main = { busy: false, askedIn: '' }
  const ctx = {
    ...{ clock, env: {}, paths: { home: testTempDir('rest-') }, log: createLogger(null, 'debug', () => {}) },
    config: {
      config: { dedicated: { enabled: true }, threads: [{ id: 'general' }, { id: 'taxes', session: 'dedicated' }] },
    },
    ...{ transport: { sendEphemeral: () => true }, mod: { liveState: () => main }, ledger: { list: () => [] } },
    permission: { pendingFor: (id: string) => id === main.askedIn },
  }
  const o = { keeper, memoryBytes: gb * 2 ** 30 }
  return { clock, calls, main, keeper, service: createBrowserService(ctx as unknown as BridgeContext, {} as never, o)! }
}

test('Chrome starts at a request and rests once the agent that used it is done and none of its cards waits', async () => {
  const { clock, calls, main, service, keeper } = setup()
  const call = service.acquire('')
  expect(calls).toEqual(['start'])
  keeper.reachable = true
  service.chromeChanged()
  const release = await call
  expect(await service.rest()).toBe(false)
  release!()
  for (const now of [{ busy: true }, { busy: false, askedIn: 'general' }]) {
    Object.assign(main, now)
    clock.advance(BROWSER_REST_MS)
    await Bun.sleep(0)
    expect(calls).toEqual(['start'])
  }
  main.askedIn = 'taxes' // another conversation's card
  clock.advance(BROWSER_REST_MS)
  expect(calls).toEqual(['start', 'close'])
  void service.open({ view_id: vid(), max_w: 800, max_h: 600 }, DEVICE)
  await until(() => calls.length === 3, 'the next start')
  await service.dispose()
})

test('a view waiting for Chrome holds it open, and more than 16 GB keep it for two hours', async () => {
  const { clock, calls, service } = setup(24)
  const id = vid()
  void service.open({ view_id: id, max_w: 800, max_h: 600 }, DEVICE)
  expect(await service.rest()).toBe(false)
  service.close(id, DEVICE)
  await until(() => !service.viewCount(), 'the view closed')
  clock.advance(BROWSER_REST_ROOMY_MS - 1)
  expect(calls).toEqual(['start'])
  clock.advance(1)
  expect(calls).toEqual(['start', 'close'])
  await service.dispose()
})

test('a tool call holds the browser until it ends, and goes on at once when no bridge listens', async () => {
  const at = paths(join(testTempDir('wake-'), 'app'))
  const sock = hubSockBeside(join(at.home, '..', 'browser'))
  expect(await wakeForTool(sock)).toBeNull()
  const held: string[] = []
  const acquire = async (thread: string) => (held.push(thread) ? () => void held.pop() : null)
  const ctx = { paths: at, log: createLogger(null, 'debug', () => {}), browser: { acquire } }
  const hub = new HubServer(ctx as unknown as BridgeContext, {} as never)
  await hub.start()
  const call = await wakeForTool(sock, 'taxes')
  expect(held).toEqual(['taxes'])
  call?.destroy()
  await until(() => !held.length, 'the hold let go')
  await hub.close()
})
