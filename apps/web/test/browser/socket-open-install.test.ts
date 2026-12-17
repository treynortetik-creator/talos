// The page's open over the REAL socket client (lib/socketBrowser.ts): `install: true` is on the wire only when asked for, and the
// Mac's first `browser.install` is an answer to the open (an install can run long before any picture), like a picture or a tab.
import { describe, expect, it, vi } from 'vitest'
import type { SocketCtx } from '../../src/lib/socket-ctx.ts'
import { createSocketBrowser } from '../../src/lib/socketBrowser.ts'

const sentFrames: Array<Record<string, unknown>> = []
let listen: ((done: () => void) => () => void) | null = null
vi.mock('../../src/lib/socketSigned.ts', () => ({
  sendSigned: async (_c: unknown, frame: Record<string, unknown>, on: (done: () => void) => () => void) => {
    sentFrames.push(frame)
    listen = on
  },
}))

const VIEW = 'bv_01J00000000000000000000000'
const handlers = new Map<string, (f: { view_id: string }) => void>()
const ctx = {
  client: {
    onFrame: (type: string, fn: (f: { view_id: string }) => void) => {
      handlers.set(type, fn)
      return () => handlers.delete(type)
    },
  },
} as unknown as SocketCtx

describe('browser.open over the socket', () => {
  it('has no install field on a plain open and install:true on an install open', async () => {
    const b = createSocketBrowser(ctx)
    await b.open({ viewId: VIEW, maxW: 800, maxH: 600 }).catch(() => {})
    await b.open({ viewId: VIEW, maxW: 800, maxH: 600, install: true }).catch(() => {})
    expect(sentFrames[0]).toEqual({ type: 'browser.open', view_id: VIEW, max_w: 800, max_h: 600 })
    expect(sentFrames[1]).toEqual({ type: 'browser.open', view_id: VIEW, max_w: 800, max_h: 600, install: true })
  })
  it('hears browser.install for its own view as the answer, and no other view', async () => {
    const b = createSocketBrowser(ctx)
    await b.open({ viewId: VIEW, maxW: 800, maxH: 600, install: true }).catch(() => {})
    const done = vi.fn()
    listen?.(done)
    expect(handlers.has('browser.install')).toBe(true)
    handlers.get('browser.install')?.({ view_id: 'bv_01J0000000000000000000000X' })
    expect(done).not.toHaveBeenCalled()
    handlers.get('browser.install')?.({ view_id: VIEW })
    expect(done).toHaveBeenCalledTimes(1)
  })
})
