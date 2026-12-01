// The Browser view's session (features/browser/session.ts) against the fake client's made-up browser and a fake canvas: what it
// sends, what it draws and in what order, the credit after each frame drawn, the tabs, the states and how a view ends, and that
// nothing drawn or done is kept. The screen itself, under the real CSP, is test/browser/browser-panel.spec.ts.
import { b64urlEncode } from '@talos-app/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RATE_PAUSE_MS } from '../../src/features/browser/input.ts'
import { BrowserSession, type BrowserViewState } from '../../src/features/browser/session.ts'
import { BROWSER_WORDS, closedWords } from '../../src/features/browser/words.ts'
import { FAKE_FRAME, FAKE_HOME } from '../../src/lib/fakeBrowser.ts'
import { createFakeClient, type FakeClient } from '../../src/lib/fakeClient.ts'

let client: FakeClient
let session: BrowserSession
let views: BrowserViewState[]
let drawn: Array<{ bytes: number; w: number; h: number }>
let drawGate: Array<() => void> | null
const view = () => views[views.length - 1] as BrowserViewState

beforeEach(() => {
  vi.useFakeTimers()
  client = createFakeClient({})
  views = []
  drawn = []
  drawGate = null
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

describe('opening', () => {
  it('sends one open with a fresh view id and the box, and a second start while it opens sends nothing', async () => {
    const first = session.start(1000.4, 600.6)
    void session.start(1, 1)
    await first
    expect(sentOf('browser.open')).toHaveLength(1)
    expect(sentOf('browser.open')[0]).toMatchObject({ max_w: 1000, max_h: 601 })
    expect(String(sentOf('browser.open')[0]?.view_id)).toMatch(/^bv_[0-9A-HJKMNP-TV-Z]{26}$/)
  })
  it('is watching once the Mac sent something: the tab, its address and the title', async () => {
    await watching()
    expect(watchingView()).toMatchObject({ url: FAKE_HOME, title: 'example.com', w: FAKE_FRAME.w, h: FAKE_FRAME.h })
    expect(watchingView().tabs).toEqual([{ tab_id: 'tab_1', url: FAKE_HOME, title: 'example.com', active: true }])
  })
  it('opens again as a new view with a new id after one ended', async () => {
    await watching()
    const first = session.id
    client.fakeBrowser.end('ended')
    expect(view().phase).toBe('ended')
    await session.start(1000, 600)
    await flush()
    expect(session.id).not.toBe(first)
    expect(sentOf('browser.open')).toHaveLength(2)
    expect(view().phase).toBe('watching')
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
  it('acks only after the picture is on screen, and a frame that waited is skipped by the credit of the newest', async () => {
    drawGate = []
    await session.start(1000, 600)
    await flush()
    expect(drawn).toHaveLength(1) // the first is being drawn, the second waits
    expect(sentOf('browser.ack')).toEqual([])
    frame(3)
    drawGate.shift()?.()
    await flush()
    // frame 2 was replaced by frame 3 while it waited: only 3 is drawn next, and its credit covers 2
    expect(drawn).toHaveLength(2)
    drawGate.shift()?.()
    await flush()
    expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 3])
  })
  it('ignores an old or repeated frame, and one for another view', async () => {
    await watching()
    const n = drawn.length
    frame(2)
    frame(1)
    frame(9, { view_id: 'bv_other' })
    await flush()
    expect(drawn).toHaveLength(n)
  })
  it('acks a frame it could not draw, so the credit goes on', async () => {
    session.dispose()
    session = new BrowserSession({
      client,
      sink: { draw: () => Promise.reject(new Error('bad jpeg')) },
      onView: (v) => void views.push(v),
    })
    await watching()
    expect(sentOf('browser.ack').map((a) => a.upto)).toEqual([1, 2])
  })
  it('refuses a frame over the size limit without drawing it', async () => {
    await watching()
    const n = drawn.length
    frame(5, { jpeg: b64urlEncode(new Uint8Array(180 * 1024 + 1)) })
    await flush()
    expect(drawn).toHaveLength(n)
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

describe('tabs', () => {
  it('follows the Mac: a new tab, selecting one, closing one', async () => {
    await watching()
    session.act({ type: 'tab', op: 'new' })
    await flush()
    expect(watchingView().tabs.map((t) => [t.tab_id, t.active])).toEqual([
      ['tab_1', false],
      ['tab_2', true],
    ])
    session.act({ type: 'tab', op: 'select', tab_id: 'tab_1' })
    await flush()
    expect(watchingView().tabs.map((t) => t.active)).toEqual([true, false])
    expect(watchingView().url).toBe(FAKE_HOME)
    session.act({ type: 'tab', op: 'close', tab_id: 'tab_2' })
    await flush()
    expect(watchingView().tabs).toHaveLength(1)
  })
  it('shows the address of the page after a nav, back and forward', async () => {
    await watching()
    session.act({ type: 'nav', url: 'https://example.org/a' })
    await flush()
    expect(watchingView().url).toBe('https://example.org/a')
    session.act({ type: 'back' })
    await flush()
    expect(watchingView().url).toBe(FAKE_HOME)
    session.act({ type: 'forward' })
    await flush()
    expect(watchingView().url).toBe('https://example.org/a')
  })
})

describe('input', () => {
  it('goes out as n 1, 2, 3 for this view only, in order', async () => {
    await watching()
    session.act({ type: 'click', x: 5, y: 6, button: 'left', count: 1 })
    session.act({ type: 'text', s: 'hi' })
    session.act({ type: 'key', key: 'Enter', code: 'Enter', mods: [], down: true })
    await flush()
    await flush()
    await flush()
    const inputs = sentOf('browser.input')
    expect(inputs.map((i) => i.n)).toEqual([1, 2, 3])
    expect(inputs.every((i) => i.view_id === session.id)).toBe(true)
    expect(client.fakeBrowser.inputs.map((i) => i.ev.type)).toEqual(['click', 'text', 'key'])
  })
  it('counts what was done while the view was still opening as Not sent', async () => {
    const p = session.start(1000, 600)
    expect(session.act({ type: 'text', s: 'x' })).toBe(false)
    await p
    await flush()
    expect(sentOf('browser.input')).toHaveLength(0)
  })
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
  it('keeps the view and sends the same n again when the relay says rate_limited', async () => {
    await watching()
    client.fakeBrowser.failNextInput('rate_limited')
    session.act({ type: 'text', s: 'a' })
    await vi.advanceTimersByTimeAsync(RATE_PAUSE_MS)
    await flush()
    expect(view().phase).toBe('watching')
    expect(sentOf('browser.input').map((i) => i.n)).toEqual([1, 1])
    expect(client.fakeBrowser.inputs.map((i) => i.n)).toEqual([1])
  })
  it('says it was too fast when the Mac closes over the number the relay held back', async () => {
    await watching()
    client.fakeBrowser.failNextInput('rate_limited')
    session.act({ type: 'text', s: 'a' })
    await flush()
    // a later frame got through ahead of the pause: the Mac saw a gap
    client.fakeBrowser.end('refused')
    expect(view()).toMatchObject({ phase: 'ended', words: expect.stringContaining(BROWSER_WORDS.tooFast) })
  })
  it('reports Not sent when the Mac goes away under it, and re-sends nothing', async () => {
    await watching()
    client.setMacOnline(false)
    session.act({ type: 'text', s: 'a' })
    session.act({ type: 'text', s: 'b' })
    await flush()
    client.setMacOnline(true)
    await flush()
    expect(sentOf('browser.input')).toHaveLength(0)
  })
})

describe('how a view ends, and what it says', () => {
  it.each([
    ['lag', closedWords('lag')],
    ['gone', BROWSER_WORDS.macAway],
    ['refused', closedWords('refused')],
    ['ended', closedWords('ended')],
  ] as const)('browser.closed %s says it in words', async (why, words) => {
    await watching()
    client.fakeBrowser.end(why)
    expect(view()).toEqual({ phase: 'ended', words })
    expect(words.length).toBeGreaterThan(10)
  })
  it("says the Mac's own reason when it gives one", async () => {
    client.fakeBrowser.refuseNext('refused', 'Chrome for Testing is not installed on this computer.')
    await session.start(1000, 600)
    await flush()
    expect(view()).toEqual({
      phase: 'ended',
      words: "The browser isn't running on your Mac: Chrome for Testing is not installed on this computer.",
    })
  })
  it('says the Mac is away when the open is answered with gone', async () => {
    client.fakeBrowser.refuseNext('gone')
    await session.start(1000, 600)
    await flush()
    expect(view()).toMatchObject({ phase: 'ended', words: BROWSER_WORDS.macAway })
  })
  it('says the Mac is offline when it is', async () => {
    client.setMacOnline(false)
    await session.start(1000, 600)
    expect(view()).toEqual({ phase: 'ended', words: BROWSER_WORDS.macAway })
  })
  it('a lost connection ends the view', async () => {
    await watching()
    session.connectionLost()
    expect(view().phase).toBe('ended')
  })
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
  it('leaving the screen ends the view the same way', async () => {
    await watching()
    session.dispose()
    expect(sentOf('browser.close')).toHaveLength(1)
  })
})
