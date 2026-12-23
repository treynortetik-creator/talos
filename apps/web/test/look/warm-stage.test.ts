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

import {
  lastWarmMs,
  loadStage,
  quietListening,
  releaseStage,
  stageReady,
  warmStage,
} from '../../src/features/look/loadStage.ts'
import { resetLookMemory } from '../../src/features/look/memory.ts'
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
})
