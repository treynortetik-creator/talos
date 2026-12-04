// The browser panel's picture stream (src/browser/view.ts) against a stand-in Chrome: what a view is sent, the credit window and
// the frame rate, following the tab in front, and everything that ends a view.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  BROWSER_JPEG_MAX_BYTES,
  BROWSER_REASON_MAX,
  b64urlDecode,
  MAX_FRAME_BYTES,
  parseFrame,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { BROWSER_ANSWER_MS, BROWSER_SETTLE_MS, BROWSER_STALL_MS } from '../../src/browser/view.ts'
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

  test('makes a blank tab when there is none', async () => {
    r = rig([])
    const id = await r.open()
    expect(r.cdp.of('Target.createTarget')[0]?.params).toEqual({ url: 'about:blank' })
    expect(r.of('browser.tabs', id).at(-1)?.tabs).toMatchObject([{ url: 'about:blank', active: true }])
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

  test('a browser with no reason to give yet, or a very long one, still answers in a frame that parses', async () => {
    for (const [why, said] of [
      [null, 'It is still starting. Try again in a moment.'],
      ['x'.repeat(5000), 'x'.repeat(BROWSER_REASON_MAX)],
    ] as const) {
      r = rig()
      r.chrome.reachable = false
      r.chrome.reason = why
      const id = await r.open()
      expect(r.of('browser.closed', id)[0]?.reason).toBe(said)
      await r.stop()
    }
  })

  test('answers ended when the browser cannot be reached after all', async () => {
    r = rig()
    r.chrome.wsUrl = 'ws://127.0.0.1:1/devtools/browser/none'
    const id = await r.open()
    expect(r.closed(id)).toEqual(['ended'])
    expect(r.service.viewCount()).toBe(0)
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

  test('two opens at once both count before either has finished', async () => {
    r = rig()
    const ids = [vid(), vid(), vid()]
    await Promise.all(ids.map((id) => r.open(id)))
    expect(r.service.viewCount()).toBe(2)
    expect(r.closed()).toEqual(['refused'])
  })

  test('opens nothing for a page that left before its open was handled', async () => {
    r = rig()
    const id = vid()
    r.service.viewerGone(id)
    await r.open(id)
    expect(r.service.viewCount()).toBe(0)
    expect(r.cdp.of('Page.startScreencast')).toEqual([])
  })

  test('a page that leaves while its view is starting leaves no screencast behind', async () => {
    r = rig()
    const id = vid()
    const opening = r.open(id)
    r.service.viewerGone(id)
    await opening
    expect(r.service.viewCount()).toBe(0)
    await until(() => r.cdp.casting().length === 0 && r.cdp.connections === 0, 'nothing left at Chrome')
    expect(r.closed(id)).toEqual([])
  })
})

describe('an open is always answered, and before the relay gives it up', () => {
  for (const method of ['Target.setDiscoverTargets', 'Target.attachToTarget', 'Page.startScreencast'])
    test(`a browser that never answers ${method}: refused, with nothing left open`, async () => {
      r = rig()
      r.cdp.hang.add(method)
      const id = vid()
      const opening = r.open(id)
      await until(() => r.cdp.of(method).length >= 1, 'the question')
      // the relay's own limit is 30 s: the Mac speaks first
      expect(BROWSER_ANSWER_MS).toBeLessThan(30_000)
      r.clock.advance(BROWSER_ANSWER_MS - 1)
      expect(r.closed(id)).toEqual([])
      r.clock.advance(1)
      expect(r.closed(id)).toEqual(['refused'])
      expect(r.service.viewCount()).toBe(0)
      if (method !== 'Target.setDiscoverTargets') {
        await opening
        await until(() => r.cdp.connections === 0, 'Chrome let go')
      }
    })

  test('a view that was answered is not ended by that limit', async () => {
    r = rig()
    const id = await r.open()
    r.clock.advance(BROWSER_ANSWER_MS * 2)
    expect(r.closed(id)).toEqual([])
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

  test('at most 512 KiB of pictures unacked', async () => {
    r = rig()
    const id = await r.open()
    const big = 180 * 1024
    await paintSent(id, big)
    await paintSent(id, big)
    r.clock.advance(100)
    r.cdp.paint(fakeJpeg(640, 400, big))
    await until(() => r.service.holding(id), 'the third held')
    expect(r.frames(id)).toHaveLength(2)
    r.service.ack(id, 2)
    await until(() => r.frames(id).length === 3, 'the third')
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

  /** Waits until the bridge has read everything Chrome said so far: news said after it arrives. */
  async function heard(id: string) {
    const title = `heard ${r.cdp.calls.length} ${r.sent.length}`
    r.cdp.navigate('TAB1', 'https://example.com/', title)
    await until(() => said(id).some((tab) => tab.title === title), 'the news')
  }

  test('a replaced picture is not answered to Chrome before the next send, so Chrome keeps to the pace', async () => {
    r = rig()
    const id = await r.open()
    await paintSent(id)
    await drained()
    for (const fill of [2, 3, 4]) expect(r.cdp.paint(fakeJpeg(640, 400, 64, fill))).toBe(1)
    await heard(id)
    expect(r.cdp.unacked()).toBe(3)
    expect(r.cdp.paint(fakeJpeg(640, 400, 64, 5))).toBe(0) // Chrome stops until it is answered
    r.clock.advance(84)
    await drained()
    expect(lastByte(r.frames(id).at(-1) as Raw)).toBe(4)
  })

  test('a view short of credit still answers the replaced pictures, a pace apart', async () => {
    r = rig()
    const id = await r.open()
    for (const fill of [1, 2, 3]) await paintSent(id, 64, fill)
    r.clock.advance(100)
    r.cdp.paint(fakeJpeg(640, 400))
    await heard(id)
    r.cdp.paint(fakeJpeg(640, 400)) // replaces it: the pace has long passed, so it is answered at once
    await drained(1)
    r.cdp.paint(fakeJpeg(640, 400)) // replaces again, within the pace
    await heard(id)
    expect(r.cdp.unacked()).toBe(2)
    r.clock.advance(84)
    await drained(1)
  })

  test('a page that went still while Chrome was stopped is asked for its picture again', async () => {
    r = rig()
    const id = await r.open()
    await paintSent(id)
    await drained()
    for (const fill of [2, 3, 4]) r.cdp.paint(fakeJpeg(640, 400, 64, fill))
    r.cdp.paint(fakeJpeg(640, 400, 64, 5)) // the page's last look, which Chrome throws away
    await heard(id)
    r.clock.advance(84)
    await drained()
    r.clock.advance(BROWSER_SETTLE_MS)
    await until(() => r.cdp.of('Page.startScreencast').length === 2, 'the screencast again')
    await until(() => r.cdp.casting().length === 1, 'running')
    r.service.ack(id, 2)
    await paintSent(id, 64, 5)
    expect(lastByte(r.frames(id).at(-1) as Raw)).toBe(5)
    // one picture at a time never stops Chrome, so a still page is left alone
    await drained()
    r.clock.advance(BROWSER_SETTLE_MS * 4)
    await heard(id)
    expect(r.cdp.of('Page.startScreencast')).toHaveLength(2)
  })

  test('never sends a picture over 180 KiB: it drops it and asks Chrome for smaller ones', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.paint(fakeJpeg(640, 400, BROWSER_JPEG_MAX_BYTES + 1))
    await until(() => Number(r.cdp.castParams()?.quality) < 60, 'a lower quality')
    expect(r.frames(id)).toEqual([])
    await paintSent(id)
  })

  test('pictures still on their way at the old quality lower it once, not once each', async () => {
    r = rig()
    await r.open()
    for (let i = 0; i < 3; i++) r.cdp.paint(fakeJpeg(640, 400, BROWSER_JPEG_MAX_BYTES + 1))
    await until(() => r.cdp.of('Page.screencastFrameAck').length === 3, 'all three answered')
    await until(() => Number(r.cdp.castParams()?.quality) < 60, 'a lower quality')
    expect(r.cdp.of('Page.startScreencast').map((c) => c.params.quality)).toEqual([60, 45])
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

  test('sixty-four tabs of long addresses still fit one frame', async () => {
    r = rig(
      Array.from({ length: 70 }, (_, i) => ({
        url: `https://example.com/${i}/${'"'.repeat(9000)}`,
        title: '"'.repeat(900),
      })),
    )
    const id = await r.open()
    const tabs = r.of('browser.tabs', id)[0] as Raw
    expect(tabs.tabs as Raw[]).toHaveLength(64)
    expect((tabs.tabs as Raw[]).filter((x) => x.active)).toHaveLength(1)
    expect(parseFrame(tabs).ok).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(tabs))).toBeLessThanOrEqual(MAX_FRAME_BYTES)
  })

  test('a picture that cannot be sent uses no credit and is answered to Chrome', async () => {
    r = rig()
    const id = await r.open()
    r.link.up = false
    for (let i = 0; i < 5; i++) {
      r.clock.advance(100)
      r.cdp.paint(fakeJpeg(640, 400))
      await drained()
    }
    r.link.up = true
    await paintSent(id)
    expect(r.frames(id)).toHaveLength(1)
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

  // The page leaves a frame it could not draw unacked (docs/PROTOCOL.md): what the bridge does with a last picture never acked.
  test('the last picture of a still page, never acked, ends the view with its reason at the stall limit; nothing else is sent meanwhile', async () => {
    r = rig()
    const id = await r.open()
    await paintSent(id)
    r.service.ack(id, 1)
    await paintSent(id, 64, 0x22) // seq 2: the page could not draw it, so it never acks it
    const sent = r.sent.length
    r.clock.advance(BROWSER_STALL_MS - 1000)
    expect(r.closed(id)).toEqual([])
    expect(r.frames(id)).toHaveLength(2)
    r.clock.advance(1000)
    expect(r.closed(id)).toEqual(['lag'])
    expect(r.sent.length).toBe(sent + 1) // the one closed frame, nothing silent
  })

  test('the next picture that is drawn recovers a view: its ack covers the one never acked, and the stall clock stops', async () => {
    r = rig()
    const id = await r.open()
    await paintSent(id) // seq 1: never acked
    await paintSent(id, 64, 0x22) // seq 2
    r.service.ack(id, 2)
    r.clock.advance(BROWSER_STALL_MS * 3)
    expect(r.closed(id)).toEqual([])
    await paintSent(id, 64, 0x33) // and the credit is whole again: a third picture goes out at once
    expect(r.frames(id)).toHaveLength(3)
  })

  test('three pictures never acked use the whole credit: the next one is held, and the view ends with its reason, never silently', async () => {
    r = rig()
    const id = await r.open()
    for (const fill of [1, 2, 3]) await paintSent(id, 64, fill)
    r.clock.advance(100)
    r.cdp.paint(fakeJpeg(640, 400, 64, 4))
    await drained(1) // the fourth is held for credit (Chrome has its answer withheld until it is sent or dropped)
    r.clock.advance(5000)
    expect(r.frames(id)).toHaveLength(3)
    r.clock.advance(BROWSER_STALL_MS)
    expect(r.closed(id)).toEqual(['lag'])
  })

  test('a still page with everything acked stays open', async () => {
    r = rig()
    const id = await r.open()
    await paintSent(id)
    r.service.ack(id, 1)
    r.clock.advance(BROWSER_STALL_MS * 3)
    expect(r.closed(id)).toEqual([])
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

  test('a closing tab that never answers does not hold the view up', async () => {
    r = rig([{ url: 'https://example.com/a' }])
    const id = await r.open()
    r.cdp.dies.set('TAB2', 'Page.enable')
    r.cdp.openTab('https://example.com/dying')
    await until(() => r.cdp.tabs.length === 1 && r.cdp.casting('TAB1').length === 1, 'back on a tab that is there')
    await paintSent(id)
    expect(r.closed(id)).toEqual([])
  })

  test('a tab that cannot be attached to is passed over', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    r.cdp.active = 'TAB2'
    r.cdp.refuse.set('TAB2', 99)
    const id = await r.open()
    expect(r.cdp.casting('TAB1')).toHaveLength(1)
    expect(r.closed(id)).toEqual([])
  })

  test('several tabs closing at once, still listed: the view ends up on a fresh one', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }, { url: 'https://example.com/c' }])
    for (const tab of ['TAB1', 'TAB2', 'TAB3']) r.cdp.refuse.set(tab, 99)
    const id = await r.open()
    expect(r.cdp.of('Target.createTarget')).toHaveLength(1)
    expect(r.cdp.casting('TAB4')).toHaveLength(1)
    expect(r.closed(id)).toEqual([])
  })

  test('when not even a fresh tab can be shown, the view ends', async () => {
    r = rig()
    r.cdp.refuseAll = true
    const id = await r.open()
    expect(r.closed(id)).toEqual(['ended'])
    expect(r.service.viewCount()).toBe(0)
    expect(r.cdp.of('Target.createTarget')).toHaveLength(1)
  })

  test('a tab that closes just as the view lands on it: the view stays and moves on', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    r.cdp.active = 'TAB2'
    r.cdp.diesStarting.add('TAB2')
    const id = await r.open()
    expect(r.cdp.casting('TAB1')).toHaveLength(1)
    expect(r.closed(id)).toEqual([])
  })

  test('a view whose session Chrome takes away attaches again', async () => {
    r = rig()
    const id = await r.open()
    const [first] = r.cdp.casting()
    r.cdp.detach('TAB1')
    await until(() => r.cdp.casting().length === 1 && r.cdp.casting()[0] !== first, 'a new session')
    await paintSent(id)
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

  test('with the agent library attached, opens on the tab in front, not the newest', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    r.cdp.quiet = true
    await r.open()
    expect(r.cdp.casting('TAB1')).toHaveLength(1)
    expect(r.cdp.casting('TAB2')).toEqual([])
  })

  test('a tab opened behind does not take the view', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.openTab('https://example.com/behind', 'Behind', true)
    await until(() => said(id).length === 2, 'it is listed')
    r.clock.advance(2000)
    await paintSent(id)
    expect(r.frames(id).at(-1)).toMatchObject({ tab_id: 'TAB1' })
    expect(r.cdp.of('Page.startScreencast')).toHaveLength(1)
  })

  test('a title a script changes is found and said', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.retitle('TAB1', 'Renamed')
    await tick(() => said(id)[0]?.title === 'Renamed', 'the new title')
    await paintSent(id)
    expect(r.frames(id).at(-1)).toMatchObject({ title: 'Renamed' })
  })

  test('a tab missing from a reading, with no news of it closing, is left', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    r.cdp.active = 'TAB2'
    const id = await r.open()
    r.cdp.vanish('TAB2')
    await tick(() => r.cdp.casting('TAB1').length === 1, 'on the tab that is there')
    await until(() => said(id).length === 1, 'one tab listed')
    await paintSent(id)
  })

  test('the looking stops with the last view', async () => {
    r = rig()
    const id = await r.open()
    r.service.close(id, DEVICE)
    await until(() => r.cdp.connections === 0, 'Chrome let go')
    expect(r.clock.pending).toBe(0)
  })

  test('says the tabs again only when they change', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.navigate('TAB1', 'https://example.com/', 'Example')
    r.cdp.navigate('TAB1', 'https://example.com/two', 'Two')
    await until(() => r.of('browser.tabs', id).length === 2, 'the change')
    expect(r.of('browser.tabs', id)[1]?.tabs).toMatchObject([{ title: 'Two' }])
  })

  test('cuts a very long address and title to what a frame takes', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.navigate('TAB1', `data:text/html,${'a'.repeat(400_000)}`, 't'.repeat(100_000))
    await until(() => r.of('browser.tabs', id).length === 2, 'the change')
    await paintSent(id)
    for (const f of r.sent) {
      expect(parseFrame(f).ok).toBe(true)
      expect(JSON.stringify(f).length).toBeLessThanOrEqual(MAX_FRAME_BYTES)
    }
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

  test('one view ending leaves the other running', async () => {
    r = rig()
    const a = await r.open()
    const b = await r.open(vid(), OTHER)
    r.service.viewerGone(a)
    await until(() => r.cdp.casting().length === 1, 'one screencast left')
    r.cdp.paint(fakeJpeg(640, 400))
    await until(() => r.frames(b).length === 1, 'its picture')
    expect(r.frames(a)).toEqual([])
  })

  test('the browser going away ends every view', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.drop()
    await until(() => r.closed(id).length === 1, 'the answer')
    expect(r.closed(id)).toEqual(['ended'])
    expect(r.service.viewCount()).toBe(0)
  })

  test('the keeper saying the browser is down ends every view', async () => {
    r = rig()
    const id = await r.open()
    r.chrome.reachable = false
    r.chrome.reason = 'Chrome ended.'
    r.service.chromeChanged()
    expect(r.closed(id)).toEqual(['ended'])
    expect(r.of('browser.closed', id)[0]?.reason).toBe('Chrome ended.')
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
