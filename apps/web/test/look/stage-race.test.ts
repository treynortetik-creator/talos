// @vitest-environment jsdom
// Two switches close together share the kept jar: the older one must not draw onto the newer one's jar.
import { describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({ log: [] as string[], compile: null as Promise<void> | null }))

vi.mock('three', async (orig) => {
  const real = await orig<typeof import('three')>()
  class FakeRenderer {
    constructor() {
      calls.log.push('renderer')
    }
    domElement = document.createElement('canvas')
    capabilities = { getMaxAnisotropy: () => 1, maxTextureSize: 4096 }
    setPixelRatio() {}
    setSize() {}
    setClearColor() {}
    render() {}
    initTexture() {
      calls.log.push('upload')
    }
    compileAsync() {
      calls.log.push('compile')
      return calls.compile ?? Promise.resolve()
    }
    dispose() {
      calls.log.push('renderer-dispose')
    }
    forceContextLoss() {
      calls.log.push('context-loss')
    }
  }
  return { ...real, WebGLRenderer: FakeRenderer }
})
vi.mock('../../src/features/look/jarModel.ts', async () => {
  const { Group, Mesh } = await import('three')
  return {
    BASE_TEXTURES: 4,
    buildJar: async (_gpu: unknown, pace?: () => Promise<void>) => {
      calls.log.push('textures')
      await pace?.()
      calls.log.push('assemble')
      return jarFake()
    },
  }
  function jarFake() {
    return {
      group: new Group(),
      panels: [],
      setPanel: (i: number) => calls.log.push(`set:${i}`),
      textures: () => [],
      baseTextures: [{}, {}, {}, {}] as never[],
      hidePanel() {},
      resetPanels: () => calls.log.push('reset'),
      prime() {},
      liftPanel: () => ({ mesh: new Mesh(), set() {} }),
      dispose: () => calls.log.push('jar-dispose'),
    }
  }
})

import { slotAt } from '../../src/features/look/slots.ts'
import { COMPILE_LIMIT_MS, createWarmStage } from '../../src/features/look/stage.ts'

const opts = (from: number, to: number) => ({
  from: { key: 'a', title: 'A', slot: slotAt(from) },
  to: { key: 'b', title: 'B', slot: slotAt(to) },
  names: {},
  viewport: { w: 390, h: 844 },
  pixelRatio: 2,
})

describe('the kept stage, two switches close together', () => {
  it("the older switch stops after its settle: its panels are never drawn on the newer switch's jar", async () => {
    const warm = await createWarmStage({ viewport: { w: 390, h: 844 }, backdrop: '#000', pixelRatio: 2, onLost() {} })
    calls.log.length = 0
    const a = warm.begin(opts(1, 6))
    const aRejected = expect(a.ready).rejects.toMatchObject({ code: 'not-ready' })
    const b = warm.begin(opts(2, 7)) // a fast second tap
    await aRejected
    await b.ready
    // only B's panels (slots 2 and 7) were set; none of A's (1 and 6)
    expect(calls.log.filter((l) => l.startsWith('set:'))).toEqual(['set:2', 'set:7'])
    warm.dispose()
  })

  it('the jar is drawn at once (before its panels are), and the turn waits for the panels', async () => {
    const warm = await createWarmStage({ viewport: { w: 390, h: 844 }, backdrop: '#000', pixelRatio: 2, onLost() {} })
    const stage = warm.begin(opts(1, 6))
    expect(stage.canvas.dataset.lookReady).toBeUndefined()
    await stage.ready
    expect(stage.canvas.dataset.lookReady).toBe('1')
    stage.dispose()
    expect(stage.canvas.dataset.lookReady).toBeUndefined()
    warm.dispose()
  })

  it('a switch whose stage is disposed while it still waits draws nothing', async () => {
    const warm = await createWarmStage({ viewport: { w: 390, h: 844 }, backdrop: '#000', pixelRatio: 2, onLost() {} })
    calls.log.length = 0
    const a = warm.begin(opts(1, 6))
    const rejected = expect(a.ready).rejects.toBeTruthy()
    warm.dispose() // the screen went (Plain, sign-out)
    await rejected
    expect(calls.log.filter((l) => l.startsWith('set:'))).toEqual([])
  })
})

describe('the kept stage is built in slices', () => {
  const warmOpts = (pace?: () => Promise<void>, signal?: AbortSignal) => ({
    viewport: { w: 390, h: 844 },
    backdrop: '#000',
    pixelRatio: 2,
    onLost() {},
    ...(pace ? { pace } : {}),
    ...(signal ? { signal } : {}),
  })

  it('nothing is made before the first wait; every step waits its turn: renderer, textures, jar, four uploads, shaders, draw', async () => {
    calls.log.length = 0
    const pace = vi.fn(async () => {
      calls.log.push('wait')
    })
    await createWarmStage(warmOpts(pace))
    expect(calls.log.slice(0, 2)).toEqual(['wait', 'renderer'])
    const steps = calls.log.filter((x) => x !== 'wait' && x !== 'reset')
    expect(steps).toEqual(['renderer', 'textures', 'assemble', 'upload', 'upload', 'upload', 'upload', 'compile'])
    // a wait before each slice, and one between the textures' arrival and the jar being put together
    expect(calls.log.filter((x) => x === 'wait')).toHaveLength(9)
    for (const step of ['renderer', 'textures', 'upload', 'compile'])
      expect(calls.log[calls.log.indexOf(step) - 1]).toBe('wait')
    expect(calls.log[calls.log.indexOf('assemble') - 1]).toBe('wait')
  })

  it('a wait that is refused partway ends the build: the jar, the renderer and its context are given back', async () => {
    calls.log.length = 0
    let n = 0
    const pace = async () => {
      if (++n === 4) throw Object.assign(new Error('released'), { code: 'released' })
    }
    await expect(createWarmStage(warmOpts(pace))).rejects.toMatchObject({ code: 'released' })
    expect(calls.log).toEqual(expect.arrayContaining(['jar-dispose', 'renderer-dispose', 'context-loss']))
    expect(calls.log).not.toContain('compile')
  })

  it('an abort ends a slice still running (shaders that never finish), and gives everything back', async () => {
    calls.log.length = 0
    calls.compile = new Promise<void>(() => {}) // a compile that never answers
    const stop = new AbortController()
    try {
      const building = createWarmStage(warmOpts(undefined, stop.signal))
      await vi.waitFor(() => expect(calls.log).toContain('compile'))
      stop.abort(Object.assign(new Error('the context was lost'), { code: 'lost' }))
      await expect(building).rejects.toMatchObject({ code: 'lost' })
      expect(calls.log).toEqual(expect.arrayContaining(['jar-dispose', 'renderer-dispose', 'context-loss']))
    } finally {
      calls.compile = null
    }
  })

  it('shaders that take longer than the limit end the build', async () => {
    vi.useFakeTimers()
    calls.log.length = 0
    calls.compile = new Promise<void>(() => {})
    try {
      const building = createWarmStage(warmOpts())
      const seen = expect(building).rejects.toThrow('the shaders took longer than')
      await vi.advanceTimersByTimeAsync(COMPILE_LIMIT_MS)
      await seen
      expect(calls.log).toContain('renderer-dispose')
    } finally {
      calls.compile = null
      vi.useRealTimers()
    }
  })
})
