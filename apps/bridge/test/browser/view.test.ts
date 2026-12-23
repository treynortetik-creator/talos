// The browser panel's picture stream (src/browser/view.ts) against a stand-in Chrome: what a view is sent, the credit window and
// the frame rate, following the tab in front, and everything that ends a view.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { BROWSER_JPEG_MAX_BYTES, b64urlDecode, MAX_FRAME_BYTES, parseFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { BROWSER_STALL_MS } from '../../src/browser/view.ts'
import { fakeJpeg } from './fake-cdp.ts'
import { DEVICE, OTHER, type Raw, rig, until, vid } from './rig.ts'

setDefaultTimeout(t(60_000))

let r: ReturnType<typeof rig>
afterEach(async () => {
  await r?.stop()
})

/** One picture, painted and sent, with the clock past the frame rate's gap first. */
async function paintSent(id: string, size = 64, fill = 0x11) {
  const before = r.frames(id).length
  r.clock.advance(100)
  r.cdp.paint(fakeJpeg(640, 400, size, fill))
  await until(() => r.frames(id).length === before + 1, 'a picture')
}
/** Waits until the stand-in has the answer to every picture: the bridge has handled all of them. */
const drained = (left = 0) => until(() => r.cdp.unacked() === left, `${left} pictures unacked at Chrome`)
/** Moves the clock on, a look at a time, until what is waited for has happened. */
async function tick(cond: () => boolean, what: string) {
  for (let i = 0; i < 40 && !cond(); i++) {
    r.clock.advance(500)
    await Bun.sleep(10) // timing-ok: a yield for the stand-in browser's answer
  }
  await until(cond, what)
}
const lastByte = (f: Raw) => b64urlDecode(f.jpeg as string).at(-3)
/** The tabs the page was last told of. */
const said = (id: string) => (r.of('browser.tabs', id).at(-1)?.tabs ?? []) as Raw[]

describe('opening a view', () => {
  test('starts a screencast of the tab in front, sends its tabs, then its pictures', async () => {
    r = rig([{ url: 'https://example.com/', title: 'Example' }])
    const id = await r.open()
    expect(r.cdp.castParams()).toEqual({
      format: 'jpeg',
      quality: 60,
      maxWidth: 800,
      maxHeight: 600,
      everyNthFrame: 1,
    })
    expect(r.of('browser.tabs', id)[0]?.tabs).toEqual([
      { tab_id: 'TAB1', url: 'https://example.com/', title: 'Example', active: true },
    ])
    const jpeg = fakeJpeg(640, 400, 200)
    r.cdp.paint(jpeg)
    await until(() => r.frames(id).length === 1, 'the picture')
    const f = r.frames(id)[0] as Raw
    expect(f).toMatchObject({ seq: 1, tab_id: 'TAB1', w: 640, h: 400, url: 'https://example.com/', title: 'Example' })
    expect([...b64urlDecode(f.jpeg as string)]).toEqual([...jpeg])
    for (const sent of r.sent) expect(parseFrame(sent).ok, String(sent.type)).toBe(true)
    await drained()
  })

  test('refuses with the plain reason when the browser is not running', async () => {
    r = rig()
    r.chrome.reachable = false
    r.chrome.reason = 'Another Chrome (process 7) is using the Talos browser profile.'
    const id = await r.open()
    expect(r.closed(id)).toEqual(['refused'])
    expect(r.of('browser.closed', id)[0]?.reason).toBe(r.chrome.reason)
    for (const f of r.sent) expect(parseFrame(f).ok, String(f.type)).toBe(true)
    expect(r.service.viewCount()).toBe(0)
    expect(r.cdp.calls).toEqual([])
  })

  test('refuses a third view, and a repeated view id ends the view that holds it', async () => {
    r = rig()
    const a = await r.open()
    const b = await r.open(vid(), OTHER)
    const c = await r.open()
    expect(r.closed(c)).toEqual(['refused'])
    expect(r.service.viewCount()).toBe(2)
    await r.open(a)
    expect(r.closed(a)).toEqual(['refused'])
    expect(r.closed(b)).toEqual([])
    expect(r.service.viewCount()).toBe(1)
  })
})

describe('the credit window and the frame rate', () => {
  test('three unacked pictures, then none until the page acks; the newest picture is the one that follows', async () => {
    r = rig()
    const id = await r.open()
    for (const fill of [1, 2, 3]) await paintSent(id, 64, fill)
    for (const fill of [4, 5, 6, 7]) {
      r.clock.advance(100)
      expect(r.cdp.paint(fakeJpeg(640, 400, 64, fill))).toBe(1) // Chrome is never left holding pictures
      await drained(1) // the newest is held, unacked; the one it replaced is acked and dropped
    }
    expect(r.frames(id)).toHaveLength(3)
    r.service.ack(id, 1)
    await until(() => r.frames(id).length === 4, 'the held picture')
    expect(r.frames(id)[3]).toMatchObject({ seq: 4 })
    expect(lastByte(r.frames(id)[3] as Raw)).toBe(7)
    await drained()
  })

  test('at most 12 pictures a second', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.paint(fakeJpeg(640, 400, 64, 1))
    await until(() => r.frames(id).length === 1, 'the first')
    r.cdp.paint(fakeJpeg(640, 400, 64, 2))
    await until(() => r.service.holding(id), 'the second held')
    r.clock.advance(82)
    expect(r.frames(id)).toHaveLength(1)
    r.clock.advance(2)
    expect(r.frames(id)).toHaveLength(2)
    await drained()
  })

  test('never sends a picture over 180 KiB: it drops it and asks Chrome for smaller ones', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.paint(fakeJpeg(640, 400, BROWSER_JPEG_MAX_BYTES + 1))
    await until(() => Number(r.cdp.castParams()?.quality) < 60, 'a lower quality')
    expect(r.frames(id)).toEqual([])
    await paintSent(id)
  })

  test('the largest picture, with a long address and title, goes in a frame the relay takes', async () => {
    r = rig([{ url: `https://example.com/${'"'.repeat(9000)}`, title: '"'.repeat(9000) }])
    const id = await r.open()
    await paintSent(id, BROWSER_JPEG_MAX_BYTES)
    for (const f of r.sent) {
      expect(parseFrame(f).ok, String(f.type)).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(f))).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    }
  })

  test('a view whose pictures go unacked for two minutes ends', async () => {
    r = rig()
    const id = await r.open()
    await paintSent(id)
    r.clock.advance(BROWSER_STALL_MS - 1000)
    expect(r.closed(id)).toEqual([])
    r.clock.advance(1000)
    expect(r.closed(id)).toEqual(['lag'])
  })
})

describe('following the tab in front', () => {
  test('a tab the agent opens takes over; closing it goes back', async () => {
    r = rig()
    const id = await r.shown()
    const next = r.cdp.openTab('https://example.com/next', 'Next')
    await until(() => r.cdp.casting(next).length === 1 && r.cdp.casting('TAB1').length === 0, 'the new tab')
    expect(r.of('browser.tabs', id).at(-1)?.tabs).toEqual([
      { tab_id: 'TAB1', url: 'https://example.com/', title: 'Example', active: false },
      { tab_id: next, url: 'https://example.com/next', title: 'Next', active: true },
    ])
    await paintSent(id)
    expect(r.frames(id).at(-1)).toMatchObject({ tab_id: next, url: 'https://example.com/next', seq: 2 })
    r.cdp.closeTab(next)
    await until(() => r.cdp.casting('TAB1').length === 1, 'back to the first tab')
    await until(() => said(id).length === 1, 'one tab listed')
  })

  test('a switch to another open tab is followed', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    const id = await r.open()
    expect(r.cdp.casting('TAB1')).toHaveLength(1)
    r.cdp.show('TAB2')
    await until(() => r.cdp.casting('TAB2').length === 1 && r.cdp.casting('TAB1').length === 0, 'the switch')
    await until(() => said(id).find((x) => x.active)?.tab_id === 'TAB2', 'the tabs say so')
  })

  test('opens on the tab that is in front, not the first one', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    r.cdp.active = 'TAB2'
    await r.open()
    expect(r.cdp.casting('TAB2')).toHaveLength(1)
    expect(r.cdp.casting('TAB1')).toEqual([])
  })

  test('with the agent library attached, a switch it makes is found in the tab strip', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    r.cdp.quiet = true
    r.cdp.active = 'TAB2'
    const id = await r.open()
    expect(r.cdp.casting('TAB2')).toHaveLength(1)
    r.cdp.show('TAB1')
    await tick(() => r.cdp.casting('TAB1').length === 1 && r.cdp.casting('TAB2').length === 0, 'the switch')
    await paintSent(id)
    expect(r.frames(id).at(-1)).toMatchObject({ tab_id: 'TAB1' })
  })
})

describe('ending a view', () => {
  test('a close from the opening device stops the screencast and lets Chrome go; another device cannot', async () => {
    r = rig()
    const id = await r.open()
    r.service.close(id, OTHER)
    expect(r.service.viewCount()).toBe(1)
    r.service.close(id, DEVICE)
    await until(() => r.service.viewCount() === 0, 'the view ended') // after the inputs received before it, which are none here
    await until(() => r.cdp.casting().length === 0 && r.cdp.connections === 0, 'Chrome let go')
    expect(r.closed(id)).toEqual(['ended'])
  })

  test('the browser going away ends every view', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.drop()
    await until(() => r.closed(id).length === 1, 'the answer')
    expect(r.closed(id)).toEqual(['ended'])
    expect(r.service.viewCount()).toBe(0)
  })

  test('a revoked device loses its views, also when the revoke is only seen later', async () => {
    r = rig()
    const a = await r.open()
    const b = await r.open(vid(), OTHER)
    r.service.endDevice(DEVICE)
    expect(r.closed(a)).toEqual(['refused'])
    r.revoked.add(OTHER)
    r.clock.advance(2000)
    r.cdp.paint(fakeJpeg(640, 400))
    await until(() => r.closed(b).length === 1, 'the second')
    expect(r.frames(b)).toEqual([])
  })

  test('a lost relay ends views quietly; a stopping bridge says so and opens no more', async () => {
    r = rig()
    const a = await r.open()
    r.service.endAll('gone', false)
    expect(r.service.viewCount()).toBe(0)
    expect(r.closed(a)).toEqual([])
    const b = await r.open()
    r.service.stopAll()
    expect(r.closed(b)).toEqual(['ended'])
    const c = await r.open()
    expect(r.closed(c)).toEqual(['ended'])
    expect(r.service.viewCount()).toBe(0)
  })
})
