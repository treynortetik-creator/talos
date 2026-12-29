import { describe, expect, it, vi } from 'vitest'
import type { SocketCtx } from '../../src/lib/socket-ctx.ts'
import { createSocketBrowser } from '../../src/lib/socketBrowser.ts'

const sentFrames: Array<Record<string, unknown>> = []
vi.mock('../../src/lib/socketSigned.ts', () => ({
  sendSigned: async (_c: unknown, frame: Record<string, unknown>) => {
    sentFrames.push(frame)
  },
}))

const VIEW = 'bv_01J00000000000000000000000'
describe('browser.open over the socket', () => {
  it('has no install field on a plain open and install:true on an install open', async () => {
    const b = createSocketBrowser({} as SocketCtx)
    await b.open({ viewId: VIEW, maxW: 800, maxH: 600 }).catch(() => {})
    await b.open({ viewId: VIEW, maxW: 800, maxH: 600, install: true }).catch(() => {})
    expect(sentFrames[0]).toEqual({ type: 'browser.open', view_id: VIEW, max_w: 800, max_h: 600 })
    expect(sentFrames[1]).toEqual({ type: 'browser.open', view_id: VIEW, max_w: 800, max_h: 600, install: true })
  })
})
