// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

const engine = vi.hoisted(() => ({ prefetchTextures: vi.fn() }))
vi.mock('../../src/features/look/engine.ts', () => engine)

import { prefetchEngine } from '../../src/features/look/loadStage.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  engine.prefetchTextures.mockClear()
})

describe('fetching ahead', () => {
  it('fetches the 3D chunk and then the texture set, in the same idle slot, so the first switch has both', async () => {
    const slot: { run?: () => void } = {}
    vi.stubGlobal('requestIdleCallback', (cb: () => void) => {
      slot.run = cb
      return 1
    })
    prefetchEngine()
    expect(engine.prefetchTextures).not.toHaveBeenCalled() // nothing before the page is idle
    slot.run?.()
    await vi.waitFor(() => expect(engine.prefetchTextures).toHaveBeenCalledTimes(1))
  })
})
