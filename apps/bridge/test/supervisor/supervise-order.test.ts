// The order the supervisor starts and quits in (supervise-order.ts): the worker lifecycle exists only after Main is attached, and is
// stopped before Main's queue is waited for, so no worker pass runs while the supervisor starts or quits.
import { describe, expect, it } from 'bun:test'
import { DRAIN_MS } from '../../src/sdk-thread/runner.ts'
import { quitInOrder, SDK_QUIT_WAIT_MS, startInOrder } from '../../src/supervisor/supervise-order.ts'

const deferred = () => {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('start', () => {
  it('builds the lifecycle after the lock re-check and after Main is attached, never before', async () => {
    const log: string[] = []
    const attached = deferred()
    const started = startInOrder({
      holdsLock: () => (log.push('lock'), true),
      lockLost: () => log.push('lost'),
      attachMain: async () => {
        log.push('attach begins')
        await attached.promise
        log.push('attach ends')
      },
      makeLifecycle: () => (log.push('lifecycle'), 'lc'),
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(log).toEqual(['lock', 'attach begins']) // Main still starting: no lifecycle, so no worker pass
    attached.resolve()
    expect(await started).toEqual({ lifecycle: 'lc' })
    expect(log).toEqual(['lock', 'attach begins', 'attach ends', 'lifecycle'])
  })

  it('a lost lock builds nothing and touches no Main', async () => {
    const log: string[] = []
    const r = await startInOrder({
      holdsLock: () => false,
      lockLost: () => log.push('lost'),
      attachMain: async () => void log.push('attach'),
      makeLifecycle: () => (log.push('lifecycle'), 'lc'),
    })
    expect(r).toBeNull()
    expect(log).toEqual(['lost'])
  })
})

describe('quit', () => {
  it('stops the lifecycle right after Main is halted, before Main’s queue has settled', async () => {
    const log: string[] = []
    const idle = deferred()
    const quit = quitInOrder({
      stopTimers: () => log.push('timers'),
      mainHalt: () => log.push('main.halt'),
      mainIdle: () => (log.push('main.idle'), idle.promise),
      mainDetach: () => log.push('main.detach'),
      lifecycleDetach: async () => void log.push('lifecycle.detach'),
      waitMs: 1_000,
    })
    await new Promise((r) => setTimeout(r, 0))
    // Main's queue has not settled yet, and the lifecycle is already stopped
    expect(log).toEqual(['timers', 'main.halt', 'lifecycle.detach', 'main.idle'])
    idle.resolve()
    await quit
    expect(log).toEqual(['timers', 'main.halt', 'lifecycle.detach', 'main.idle', 'main.detach'])
  })

  it('waits for the lifecycle, bounded: one that never settles does not hold the quit', async () => {
    await quitInOrder({
      stopTimers: () => {},
      mainHalt: () => {},
      mainIdle: async () => {},
      mainDetach: () => {},
      lifecycleDetach: () => new Promise<void>(() => {}),
      waitMs: 30, // timing-ok: the bound under test, small on purpose
    })
    // reaching here is the assertion: without the bound the quit would wait for ever and the test would time out
    expect(true).toBe(true)
  })

  it('a quit before the lifecycle exists (Main still starting) has nothing to detach', async () => {
    const log: string[] = []
    await quitInOrder({
      stopTimers: () => log.push('timers'),
      mainHalt: () => log.push('main.halt'),
      mainIdle: async () => void log.push('main.idle'),
      mainDetach: () => log.push('main.detach'),
      lifecycleDetach: null,
    })
    expect(log).toEqual(['timers', 'main.halt', 'main.idle', 'main.detach'])
  })
})

describe('quit with an SDK side', () => {
  it('gives the SDK side more than its own drain of running turns, so the drain is not cut at the panes’ 5 s', () => {
    expect(SDK_QUIT_WAIT_MS).toBeGreaterThan(DRAIN_MS)
  })

  it('detaches the panes first and in parallel with the SDK drain, and waits for the SDK side for its own, longer time', async () => {
    const log: string[] = []
    const t0 = Date.now()
    await quitInOrder({
      stopTimers: () => log.push('timers'),
      mainHalt: () => log.push('main.halt'),
      mainIdle: async () => void log.push('main.idle'),
      mainDetach: () => log.push('main.detach'),
      lifecycleDetach: async () => void log.push('lifecycle.detach'),
      sdkStop: async () => {
        log.push('sdk.start')
        await new Promise((r) => setTimeout(r, 120)) // timing-ok: the drain under test, longer than the panes' wait on purpose
        log.push('sdk.done')
      },
      waitMs: 30, // timing-ok: the panes' own, shorter wait
      sdkWaitMs: 2_000,
    })
    // both started right after Main was halted, the panes did not wait for the SDK, and the quit waited for the SDK side
    expect(log.slice(0, 4)).toEqual(['timers', 'main.halt', 'lifecycle.detach', 'sdk.start'])
    expect(log.at(-1)).toBe('sdk.done')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100)
  })

  it('does not wait for ever for an SDK side that never settles', async () => {
    await quitInOrder({
      stopTimers: () => {},
      mainHalt: () => {},
      mainIdle: async () => {},
      mainDetach: () => {},
      lifecycleDetach: async () => {},
      sdkStop: () => new Promise<void>(() => {}),
      waitMs: 10, // timing-ok: the bound under test
      sdkWaitMs: 40, // timing-ok: the bound under test
    })
    expect(true).toBe(true)
  })
})
