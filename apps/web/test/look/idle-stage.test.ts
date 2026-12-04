// @vitest-environment jsdom
// The idle scene on the kept stage (three.js and the jar faked, as in stage-race.test.ts): the decal is built in slices, a release
// during that takes it away and disposes of it, and ending the scene gives back the canvas and the pixel ratio.
import { describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => ({
  log: [] as string[],
  ratio: [] as number[],
  compile: null as Promise<void> | null,
  decalGate: null as Promise<void> | null,
}))

vi.mock('three', async (orig) => {
  const real = await orig<typeof import('three')>()
  class FakeRenderer {
    domElement = document.createElement('canvas')
    capabilities = { getMaxAnisotropy: () => 1, maxTextureSize: 4096 }
    setPixelRatio(r: number) {
      calls.ratio.push(r)
    }
    setSize() {}
    setClearColor() {}
    render() {}
    initTexture() {}
    compileAsync() {
      return calls.compile ?? Promise.resolve()
    }
    dispose() {}
    forceContextLoss() {}
  }
  return { ...real, WebGLRenderer: FakeRenderer }
})
vi.mock('../../src/features/look/jarModel.ts', async () => {
  const { Group } = await import('three')
  return {
    BASE_TEXTURES: 4,
    buildJar: async () => ({
      group: new Group(),
      panels: [],
      setPanel() {},
      textures: () => [],
      baseTextures: [{}, {}, {}, {}] as never[],
      maps: { normal: null, orm: null },
      maxAnisotropy: 1,
      hidePanel() {},
      resetPanels() {},
      prime() {},
      liftPanel: () => ({ mesh: new Group(), set() {} }),
      dispose() {},
    }),
  }
})
vi.mock('../../src/features/look/idle/decal.ts', async () => {
  const { Mesh } = await import('three')
  return {
    buildDecal: async () => {
      if (calls.decalGate) await calls.decalGate
      const mesh = new Mesh()
      calls.log.push('decal-built')
      return { mesh, texture: {}, update() {}, dispose: () => calls.log.push('decal-dispose') }
    },
  }
})

import { createWarmStage } from '../../src/features/look/stage.ts'

const vp = { w: 390, h: 844 }
const make = () => createWarmStage({ viewport: vp, backdrop: '#000', pixelRatio: 2, onLost() {} })

describe('prepareIdle', () => {
  it('builds the decal once, adds it to the jar hidden, and a second call does nothing', async () => {
    calls.log.length = 0
    const warm = await make()
    await warm.prepareIdle()
    await warm.prepareIdle()
    expect(calls.log.filter((l) => l === 'decal-built')).toHaveLength(1)
    warm.dispose()
    expect(calls.log).toContain('decal-dispose') // the kept stage's own dispose takes it too
  })

  it('a release while the decal is being built disposes of it and rejects: nothing is left on the jar', async () => {
    calls.log.length = 0
    let open: () => void = () => {}
    calls.decalGate = new Promise<void>((r) => {
      open = r
    })
    try {
      const warm = await make()
      const preparing = warm.prepareIdle()
      const refused = expect(preparing).rejects.toMatchObject({ code: 'not-ready' })
      warm.dispose() // released (the page hid, the context was lost)
      open()
      await refused
      expect(calls.log.filter((l) => l === 'decal-dispose')).toHaveLength(1)
    } finally {
      calls.decalGate = null
    }
  })

  it('an abort while its shaders compile removes the decal from the jar and disposes of it', async () => {
    calls.log.length = 0
    const warm = await make()
    calls.compile = new Promise<void>(() => {}) // a compile that never answers
    const stop = new AbortController()
    try {
      const preparing = warm.prepareIdle(undefined, stop.signal)
      const refused = expect(preparing).rejects.toMatchObject({ code: 'released' })
      await vi.waitFor(() => expect(calls.log).toContain('decal-built'))
      stop.abort(Object.assign(new Error('released'), { code: 'released' }))
      await refused
      expect(calls.log).toContain('decal-dispose')
      // and idle() now refuses: the art is not there
      expect(() => warm.idle({ viewport: vp, pixelRatio: 2 })).toThrow(expect.objectContaining({ code: 'not-ready' }))
    } finally {
      calls.compile = null
      warm.dispose()
    }
  })

  it('idle() before prepareIdle has finished throws not-ready', async () => {
    const warm = await make()
    expect(() => warm.idle({ viewport: vp, pixelRatio: 2 })).toThrow(expect.objectContaining({ code: 'not-ready' }))
    warm.dispose()
  })
})

describe('ending the idle scene', () => {
  it('gives back the canvas, hides the decal and puts the pixel ratio back where setQuality had lowered it', async () => {
    const warm = await make()
    await warm.prepareIdle()
    const stage = warm.idle({ viewport: vp, pixelRatio: 2 })
    document.body.append(stage.canvas)
    stage.setQuality(1)
    expect(calls.ratio.at(-1)).toBe(1)
    stage.dispose()
    expect(stage.canvas.isConnected).toBe(false)
    expect(calls.ratio.at(-1)).toBe(2)
    warm.dispose()
  })

  it('a switch that takes the jar over restores the full ratio on its own, and the old idle scene no longer draws', async () => {
    const warm = await make()
    await warm.prepareIdle()
    const stage = warm.idle({ viewport: vp, pixelRatio: 2 })
    stage.setQuality(1)
    const sw = warm.begin({
      from: { key: 'a', title: 'A', slot: { index: 1, id: 'x', band: 0, angleIndex: 0, angleDeg: 45 } },
      to: { key: 'b', title: 'B', slot: { index: 2, id: 'y', band: 0, angleIndex: 1, angleDeg: 135 } },
      names: {},
      viewport: vp,
      pixelRatio: 2,
    })
    expect(calls.ratio.at(-1)).toBe(2)
    stage.setQuality(1) // a stale scene must not touch the new switch's renderer
    expect(calls.ratio.at(-1)).toBe(2)
    sw.dispose()
    warm.dispose()
  })
})
