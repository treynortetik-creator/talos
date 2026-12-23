// The Browser view's session (features/browser/session.ts) against the fake client's made-up browser and a fake canvas: what it
// sends, what it draws and in what order, the credit after each frame drawn, the tabs, the states and how a view ends, and that
// nothing drawn or done is kept. The screen itself, under the real CSP, is test/browser/browser-panel.spec.ts.
import { b64urlEncode } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserInputState } from '../../src/features/browser/input.ts'
import {
  AGAIN_MS,
  AGAIN_SLOW_MS,
  BrowserSession,
  type BrowserViewState,
  REDRAW_MS,
} from '../../src/features/browser/session.ts'
import { BROWSER_WORDS } from '../../src/features/browser/words.ts'
import { FAKE_FRAME, FAKE_HOME } from '../../src/lib/fakeBrowser.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

let client: FakeClient
let session: BrowserSession
let views: BrowserViewState[]
let drawn: Array<{ bytes: number; w: number; h: number }>
let drawGate: Array<() => void> | null
let inputStates: BrowserInputState[]
let mayAsk: boolean
const view = () => views[views.length - 1] as BrowserViewState

beforeEach(() => {
  vi.useFakeTimers()
  client = createFakeClient({})
  views = []
  drawn = []
  drawGate = null
  inputStates = []
  mayAsk = true
  session = new BrowserSession({
    client,
    sink: {
      draw: (jpeg, w, h) => {
        drawn.push({ bytes: jpeg.length, w, h })
        if (!drawGate) return Promise.resolve()
        return new Promise<void>((resolve) => drawGate?.push(resolve))
      },
    },
    onView: (v) => void views.push(v),
    onInput: (i) => void inputStates.push(i),
    againBox: () => (mayAsk ? { maxW: 1000, maxH: 600 } : null),
  })
})
afterEach(() => {
  session.dispose()
  client.close()
  vi.useRealTimers()
})

const sentOf = (type: string) => client.fakeBrowser.sent.filter((f) => f.type === type)
const flush = () => vi.advanceTimersByTimeAsync(0)
async function watching() {
  await session.start(1000, 600)
  await flush()
  expect(view().phase).toBe('watching')
}
const watchingView = () => view() as Extract<BrowserViewState, { phase: 'watching' }>
const frame = (seq: number, over: Record<string, unknown> = {}) =>
  client.emit('browser.frame', {
    view_id: session.id as string,
    seq,
    tab_id: 'tab_1',
    w: 16,
    h: 8,
    jpeg: b64urlEncode(Uint8Array.of(1, 2, 3)),
    url: 'https://example.com/x',
    title: 'X',
    ...over,
  })

describe('a browser that is not installed', () => {
  it('shows the percent while it installs, then watches by itself when the Mac opens the view', async () => {
    client.fakeBrowser.needInstall(202)
    await session.start(1000, 600, true)
    await flush()
    expect(view()).toEqual({ phase: 'installing', pct: 0 })
    client.fakeBrowser.installProgress(37)
    expect(view()).toEqual({ phase: 'installing', pct: 37 })
    client.fakeBrowser.finishInstall()
    await flush()
    expect(view().phase).toBe('watching')
  })
})

describe('a browser that was not running when the page asked', () => {
  const DOWN = "The browser isn't running on your Mac: Chrome ended."
  const down = async () => {
    client.fakeBrowser.refuseNext('refused', 'Chrome ended.')
    await session.start(1000, 600)
    await flush()
    expect(view()).toEqual({ phase: 'ended', words: DOWN })
  }
  const opens = () => sentOf('browser.open')

  it('switches to the browser by itself once it is running, as a new view', async () => {
    await down()
    await vi.advanceTimersByTimeAsync(AGAIN_MS)
    expect(view().phase).toBe('watching')
    expect(opens()).toHaveLength(2)
    expect(opens()[1]).toMatchObject({ max_w: 1000, max_h: 600 })
    expect(opens()[1]).not.toHaveProperty('install')
    expect(opens()[1]?.view_id).not.toBe(opens()[0]?.view_id)
    await vi.advanceTimersByTimeAsync(AGAIN_SLOW_MS * 3)
    expect(opens()).toHaveLength(2)
  })
})

describe('frames and the credit', () => {
  it('draws every frame in order and acks each one after it is drawn, up to its seq', async () => {
    await watching()
    expect(drawn).toHaveLength(2)
    expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 2])
    frame(3)
    await flush()
    expect(drawn.at(-1)).toEqual({ bytes: 3, w: 16, h: 8 })
    expect(sentOf('browser.ack').at(-1)).toMatchObject({ upto: 3, view_id: session.id })
  })
  describe('a frame that was not drawn', () => {
    /** A session whose sink fails the next `fail.n` draws (a decode error). */
    const failing = (fail: { n: number }) => {
      session.dispose()
      session = new BrowserSession({
        client,
        sink: {
          draw: (jpeg, w, h) => {
            drawn.push({ bytes: jpeg.length, w, h })
            if (fail.n > 0) {
              fail.n--
              return Promise.reject(new Error('bad jpeg'))
            }
            return Promise.resolve()
          },
        },
        onView: (v) => void views.push(v),
      })
    }
    const shows = () => {
      const { url, title, w, h } = watchingView()
      return { url, title, w, h }
    }
    const first = { url: FAKE_HOME, title: 'example.com', w: FAKE_FRAME.w, h: FAKE_FRAME.h }
    const bad = { w: 32, h: 16, url: 'https://example.com/undrawn', title: 'Undrawn' }

    it('tries a failed frame once per retry interval until it draws, then shows and acks it', async () => {
      const fail = { n: 0 }
      failing(fail)
      await watching()
      fail.n = 3 // both initial attempts and the first timed retry
      frame(3, bad)
      await flush()
      expect(fail.n).toBe(1)
      expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 2])
      await vi.advanceTimersByTimeAsync(REDRAW_MS)
      expect(fail.n).toBe(0)
      expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 2])
      expect(shows()).toEqual(first)
      await vi.advanceTimersByTimeAsync(REDRAW_MS)
      expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 2, 3])
      expect(shows()).toEqual({ url: bad.url, title: bad.title, w: 32, h: 16 })
      const n = drawn.length
      await vi.advanceTimersByTimeAsync(REDRAW_MS * 5)
      expect(drawn).toHaveLength(n) // drawn: nothing is tried again
    })
  })
  it('keeps no picture: the view holds sizes and words only, and nothing is put in storage', async () => {
    await watching()
    frame(3)
    await flush()
    const text = JSON.stringify(views)
    expect(text).not.toContain('jpeg')
    expect(text).not.toContain(b64urlEncode(Uint8Array.of(1, 2, 3)))
    expect(localStorage.length + sessionStorage.length).toBe(0)
  })
})

describe('input', () => {
  it('ends the view, and tells the Mac, when an input is refused', async () => {
    await watching()
    client.fakeBrowser.failNextInput('stale')
    session.act({ type: 'text', s: 'a' })
    await flush()
    await flush()
    expect(view()).toMatchObject({ phase: 'ended', words: expect.stringContaining(BROWSER_WORDS.outOfStep) })
    expect(sentOf('browser.close')).toHaveLength(1)
    expect(session.act({ type: 'text', s: 'b' })).toBe(false)
  })
})

describe('how a view ends, and what it says', () => {
  it('Close tells the Mac once and goes idle; later frames are not drawn', async () => {
    await watching()
    const id = session.id
    const n = drawn.length
    session.close()
    expect(view()).toEqual({ phase: 'idle' })
    expect(sentOf('browser.close')).toEqual([{ type: 'browser.close', view_id: id }])
    client.emit('browser.frame', {
      view_id: id as string,
      seq: 9,
      tab_id: 't',
      w: 8,
      h: 8,
      jpeg: 'AQID',
      url: 'u',
      title: 't',
    })
    await flush()
    expect(drawn).toHaveLength(n)
  })
})
