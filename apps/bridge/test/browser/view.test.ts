import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { b64urlDecode } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { fakeJpeg } from './fake-cdp.ts'
import { DEVICE, OTHER, type Raw, rig, until, vid } from './rig.ts'

setDefaultTimeout(t(60_000))
let r: ReturnType<typeof rig>
afterEach(() => r?.stop())
function openView(tabs?: Parameters<typeof rig>[0]) {
  r = rig(tabs)
  return r.open()
}
/** One picture, painted and sent, with the clock past the frame rate's gap first. */
async function paintSent(id: string, size = 64, fill = 0x11) {
  const before = r.frames(id).length
  r.clock.advance(100)
  r.cdp.paint(fakeJpeg(640, 400, size, fill))
  await until(() => r.frames(id).length === before + 1, 'a picture')
}
/** Waits until the stand-in has the answer to every picture: the bridge has handled all of them. */
const drained = (left = 0) => until(() => r.cdp.unacked() === left, `${left} pictures unacked at Chrome`)
const lastByte = (f: Raw) => b64urlDecode(f.jpeg as string).at(-3)
const said = (id: string) => (r.of('browser.tabs', id).at(-1)?.tabs ?? []) as Raw[]
describe('the credit window and the frame rate', () => {
  test('three unacked pictures, then none until the page acks; the newest picture is the one that follows', async () => {
    const id = await openView()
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
})
describe('ending a view', () => {
  test('a revoked device loses its views, also when the revoke is only seen later', async () => {
    const a = await openView()
    const b = await r.open(vid(), OTHER)
    r.service.endDevice(DEVICE)
    expect(r.closed(a)).toEqual(['refused'])
    r.revoked.add(OTHER)
    r.clock.advance(2000)
    r.cdp.paint(fakeJpeg(640, 400))
    await until(() => r.closed(b).length === 1, 'the second')
    expect(r.frames(b)).toEqual([])
  })
})
