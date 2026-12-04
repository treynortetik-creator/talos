// @vitest-environment jsdom
// The kept stage: built once in idle time, reused by every switch, released on hide / context loss / Plain, rebuilt on the next idle.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const eng = vi.hoisted(() => ({
  built: [] as {
    dispose: ReturnType<typeof vi.fn>
    begin: ReturnType<typeof vi.fn>
    prepareIdle: ReturnType<typeof vi.fn>
    onLost: () => void
  }[],
  failBuild: false,
  buildGate: null as Promise<void> | null,
  lostDuringBuild: false,
  idleError: null as unknown,
}))
vi.mock('../../src/features/look/engine.ts', () => ({
  prefetchTextures: vi.fn(),
  createWarmStage: vi.fn(async (o: { onLost: () => void }) => {
    if (eng.buildGate) await eng.buildGate
    if (eng.lostDuringBuild) {
      eng.lostDuringBuild = false
      o.onLost() // the context goes while the jar is still being built
    }
    if (eng.failBuild) throw new Error('no context')
    const w = {
      canvas: document.createElement('canvas'),
      dispose: vi.fn(),
      begin: vi.fn(async () => ({ canvas: document.createElement('canvas'), frame() {}, dispose() {} })),
      prepareIdle: vi.fn(async () => {
        if (eng.idleError) throw eng.idleError
      }),
      onLost: o.onLost,
    }
    eng.built.push(w)
    return w
  }),
}))

import * as engine from '../../src/features/look/engine.ts'
import {
  lastWarmMs,
  loadStage,
  onStageGone,
  prefetchEngine,
  prepareIdleStage,
  quietListening,
  releaseStage,
  stageReady,
  warmStage,
  whenIdle,
} from '../../src/features/look/loadStage.ts'
import { lookMemory, resetLookMemory } from '../../src/features/look/memory.ts'
import { slotAt } from '../../src/features/look/slots.ts'

const plan = {
  mode: 'amphora' as const,
  from: { key: 'a', title: 'A', slot: slotAt(1) },
  to: { key: 'b', title: 'B', slot: slotAt(2) },
}
const vp = { w: 390, h: 844 }

beforeEach(() => {
  eng.built.length = 0
  eng.failBuild = false
  eng.buildGate = null
  eng.lostDuringBuild = false
  eng.idleError = null
  resetLookMemory()
})
afterEach(() => {
  releaseStage()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the kept stage', () => {
  it('is built once and every switch after it reuses it: no second build, no dispose between switches', async () => {
    await warmStage()
    expect(stageReady()).toBe(true)
    expect(lastWarmMs()).toBeGreaterThanOrEqual(0)
    for (let i = 0; i < 5; i++) await loadStage(plan, vp)
    expect(eng.built).toHaveLength(1)
    expect(eng.built[0]?.begin).toHaveBeenCalledTimes(5)
    expect(eng.built[0]?.dispose).not.toHaveBeenCalled()
    await warmStage() // asking again builds nothing more
    expect(eng.built).toHaveLength(1)
    expect(quietListening()).toBe(0) // built: the page's listeners are off
  })

  it('a switch that starts before it is built fails with not-ready (that switch only), and starts the build', async () => {
    await expect(loadStage(plan, vp)).rejects.toMatchObject({ code: 'not-ready' })
    expect(lookMemory.broken).toBe(false)
    await vi.waitFor(() => expect(stageReady()).toBe(true))
    await expect(loadStage(plan, vp)).resolves.toBeTruthy()
  })

  it('is released when the page hides, and built again by the next idle slot', async () => {
    await warmStage()
    releaseStage()
    expect(stageReady()).toBe(false)
    expect(eng.built[0]?.dispose).toHaveBeenCalledTimes(1)
    await warmStage()
    expect(eng.built).toHaveLength(2)
    expect(stageReady()).toBe(true)
  })

  it('a build still running when it is released is thrown away, not kept', async () => {
    let open: () => void = () => {}
    eng.buildGate = new Promise<void>((r) => {
      open = r
    })
    const building = warmStage()
    await vi.waitFor(() => expect(engine.createWarmStage).toHaveBeenCalled()) // the chunk is in: the build has begun
    releaseStage()
    open()
    await building
    expect(quietListening()).toBe(0)
    expect(stageReady()).toBe(false)
    expect(eng.built[0]?.dispose).toHaveBeenCalledTimes(1)
  })

  it('released before the 3D chunk has arrived: nothing is built at all', async () => {
    const before = vi.mocked(engine.createWarmStage).mock.calls.length
    const building = warmStage()
    releaseStage()
    await building
    expect(vi.mocked(engine.createWarmStage).mock.calls.length).toBe(before)
    expect(stageReady()).toBe(false)
  })

  it('the build is paced by the page: it is handed a pace, and a release stops it where it waits', async () => {
    let paced: (() => Promise<void>) | undefined
    vi.mocked(engine.createWarmStage).mockImplementationOnce(async (o) => {
      paced = (o as { pace?: () => Promise<void> }).pace
      await paced?.() // waits for a quiet page: never comes in this test
      throw new Error('not reached')
    })
    const building = warmStage()
    await vi.waitFor(() => expect(paced).toBeTypeOf('function'))
    releaseStage()
    await building // the wait was ended by the release, and the build with it
    expect(stageReady()).toBe(false)
    expect(quietListening()).toBe(0) // released: the listeners went with it
    expect(lookMemory.broken).toBe(false) // a released build is not a device that cannot do 3D
  })

  it('a lost GL context releases it', async () => {
    await warmStage()
    eng.built[0]?.onLost()
    expect(stageReady()).toBe(false)
    expect(eng.built[0]?.dispose).toHaveBeenCalledTimes(1)
  })

  it('a build that fails after its context was lost counts as a loss (rebuilt), never as a device without 3D', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    vi.mocked(engine.createWarmStage).mockImplementationOnce(async (o) => {
      ;(o as { onLost: () => void }).onLost() // the context goes while the jar is built...
      throw Object.assign(new Error('the context was lost'), { code: 'lost' }) // ...and the build is ended by it
    })
    await warmStage()
    expect(lookMemory.broken).toBe(false)
    expect(lookMemory.losses).toBe(1)
    expect(quietListening()).toBe(0)
    await vi.advanceTimersByTimeAsync(1000)
    expect(stageReady()).toBe(true) // built again in the next idle slot
  })

  it('shaders too slow to build (past the limit) turn 3D off for the session as slow, not as no WebGL', async () => {
    vi.mocked(engine.createWarmStage).mockImplementationOnce(async () => {
      throw Object.assign(new Error('the shaders took longer than 10000 ms'), { code: 'slow' })
    })
    await warmStage()
    expect(lookMemory).toMatchObject({ broken: true, why: 'slow' })
  })

  it('a device that cannot make a context is remembered as such, and not asked again', async () => {
    eng.failBuild = true
    await warmStage()
    expect(quietListening()).toBe(0) // failed: the listeners are off too
    expect(lookMemory).toMatchObject({ broken: true, why: 'no-webgl' })
    await warmStage()
    expect(eng.built).toHaveLength(0)
  })

  it('with no requestIdleCallback (Safari) the chunk, the textures and then the stage are still fetched, by timers', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    const stop = prefetchEngine()
    expect(stageReady()).toBe(false)
    await vi.advanceTimersByTimeAsync(3000) // the chunk and textures
    await vi.advanceTimersByTimeAsync(500) // the stage, in its own slot
    await vi.advanceTimersByTimeAsync(0)
    expect(stageReady()).toBe(true)
    stop()
  })

  it('cancelling the fetch-ahead before its second slot builds nothing', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    const stop = prefetchEngine()
    await vi.advanceTimersByTimeAsync(3000)
    stop()
    await vi.advanceTimersByTimeAsync(2000)
    expect(stageReady()).toBe(false)
  })

  it('whenIdle uses requestIdleCallback where there is one', () => {
    const ric = vi.fn(() => 7)
    const cancel = vi.fn()
    vi.stubGlobal('requestIdleCallback', ric)
    vi.stubGlobal('cancelIdleCallback', cancel)
    whenIdle(() => {}, 100)()
    expect(ric).toHaveBeenCalledTimes(1)
    expect(cancel).toHaveBeenCalledWith(7)
  })

  it('a lost context is followed by a rebuild in the next idle slot: a switch in between is not-ready, the one after is 3D', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    await warmStage()
    eng.built[0]?.onLost()
    expect(stageReady()).toBe(false)
    await expect(loadStage(plan, vp)).rejects.toMatchObject({ code: 'not-ready' }) // the page was not hidden: nothing else would rebuild
    await vi.advanceTimersByTimeAsync(1000)
    expect(stageReady()).toBe(true)
    expect(eng.built).toHaveLength(2)
    await expect(loadStage(plan, vp)).resolves.toBeTruthy()
  })

  it('a context lost while the stage is still being built does not break the listener, and the build is thrown away and redone', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    eng.lostDuringBuild = true
    await warmStage()
    expect(quietListening()).toBe(0)
    expect(lookMemory.broken).toBe(false) // not held against the device
    expect(stageReady()).toBe(false)
    expect(eng.built[0]?.dispose).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(stageReady()).toBe(true)
    expect(eng.built).toHaveLength(2)
  })

  it('a lost context with no switch at all is rebuilt in the next idle slot (not only when the page is shown again)', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    await warmStage()
    eng.built[0]?.onLost()
    expect(stageReady()).toBe(false)
    await vi.advanceTimersByTimeAsync(1000)
    expect(stageReady()).toBe(true)
  })

  it('one or two context losses still rebuild; the third ends 3D for the session: no fourth build, a crossfade with why gl-lost', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    await warmStage()
    for (let n = 1; n <= 2; n++) {
      eng.built.at(-1)?.onLost()
      await vi.advanceTimersByTimeAsync(1000)
      expect(stageReady()).toBe(true)
      expect(eng.built).toHaveLength(n + 1)
    }
    eng.built.at(-1)?.onLost() // the third
    await vi.advanceTimersByTimeAsync(5000)
    expect(eng.built).toHaveLength(3) // no fourth
    expect(stageReady()).toBe(false)
    expect(lookMemory).toMatchObject({ broken: true, why: 'gl-lost' })
    await expect(loadStage(plan, vp)).rejects.toMatchObject({ code: 'not-ready' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(eng.built).toHaveLength(3)
    // the next switch is planned as a crossfade, and the debug line says why
    const { explainSwitch } = await import('../../src/features/look/plan.ts')
    const { slotFor } = await import('../../src/features/look/slots.ts')
    const v = (id: string) => ({ kind: 'thread' as const, id })
    expect(
      explainSwitch({
        look: 'amphora',
        reducedMotion: false,
        navType: 'PUSH',
        from: v('a'),
        to: v('b'),
        titleOf: () => '',
        slotOf: slotFor,
      }),
    ).toEqual({ path: 'crossfade', why: 'gl-lost' })
  })

  it('losses that happen while the stage is still being built count too', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestIdleCallback', undefined)
    for (let n = 0; n < 3; n++) {
      eng.lostDuringBuild = true
      releaseStage() // (the page was hidden and is back: not a loss itself)
      await warmStage()
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(lookMemory).toMatchObject({ broken: true, why: 'gl-lost' })
    const builds = eng.built.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(eng.built).toHaveLength(builds) // and no more builds
  })
})

describe('the idle scene on the kept stage', () => {
  it('a lost context, like any release, tells what stands on the stage (the idle scene) that it is gone', async () => {
    await warmStage()
    const gone = vi.fn()
    const off = onStageGone(gone)
    eng.built[0]?.onLost()
    expect(gone).toHaveBeenCalledTimes(1)
    expect(stageReady()).toBe(false)
    off()
    releaseStage()
    expect(gone).toHaveBeenCalledTimes(1) // a cancelled listener is not called again
  })

  it('prepares the art on the kept stage and says so', async () => {
    await expect(prepareIdleStage()).resolves.toBe(true)
    expect(eng.built[0]?.prepareIdle).toHaveBeenCalledTimes(1)
    expect(lookMemory.broken).toBe(false)
  })

  it('shaders too slow to build hold the device back, so the next idle does not retry them every three minutes', async () => {
    eng.idleError = Object.assign(new Error('the idle shaders took longer than 10000 ms'), { code: 'slow' })
    await expect(prepareIdleStage()).resolves.toBe(false)
    expect(lookMemory.broken).toBe(true)
    expect(lookMemory.why).toBe('slow')
  })

  it('any other failure to prepare is just a no for now, not held against the device', async () => {
    eng.idleError = new Error('the idle art is missing')
    await expect(prepareIdleStage()).resolves.toBe(false)
    expect(lookMemory.broken).toBe(false)
  })
})
