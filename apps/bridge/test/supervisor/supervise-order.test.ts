// The order the supervisor starts and quits in (supervise-order.ts): the worker lifecycle exists only after Main is attached, and is
// stopped before Main's queue is waited for, so no worker pass runs while the supervisor starts or quits.
import { describe, expect, it } from 'bun:test'
import { quitInOrder, startInOrder } from '../../src/supervisor/supervise-order.ts'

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
