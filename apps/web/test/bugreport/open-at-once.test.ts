import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Capture } from '../../src/features/bugreport/capture.ts'

let pending: Array<(c: Capture) => void> = []
vi.mock('../../src/features/bugreport/capture.ts', () => ({
  capturePage: () => new Promise<Capture>((r) => pending.push(r)),
  blankCapture: () => document.createElement('canvas'),
  pictureFromFile: async () => ({ canvas: document.createElement('canvas'), ok: true, skipped: 0 }),
  readBackKnown: () => null,
}))

import { useBugReport } from '../../src/features/bugreport/store.ts'

const pic = (ok = true): Capture => ({ canvas: document.createElement('canvas'), ok, skipped: 0 })
beforeEach(() => {
  pending = []
  vi.useFakeTimers()
  useBugReport.getState().close()
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(() => f(0), 0))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Report a bug opens at once', () => {
  it('a picture the owner added is kept when the capture lands late', async () => {
    const started = useBugReport.getState().start()
    await vi.advanceTimersByTimeAsync(10)
    const mine = pic()
    useBugReport.getState().setPicture(mine)
    expect(pending).toHaveLength(1)
    pending[0]?.(pic())
    await started
    expect(useBugReport.getState().capture).toBe(mine)
  })
})
