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
})

describe('quit with an SDK side', () => {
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
})
