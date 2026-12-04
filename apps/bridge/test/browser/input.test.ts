// The browser panel's input (src/browser/input.ts, view.ts): each event as the DevTools calls it becomes, frame pixels scaled to
// the page's, and at most once.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { BrowserEventT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { BROWSER_CLOSE_WAIT_MS } from '../../src/browser/view.ts'
import { fakeJpeg } from './fake-cdp.ts'
import { DEVICE, OTHER, rig, until, vid } from './rig.ts'

setDefaultTimeout(t(60_000))

let r: ReturnType<typeof rig>
afterEach(async () => {
  await r?.stop()
})

const mouse = () => r.cdp.of('Input.dispatchMouseEvent').map((c) => c.params)
const keys = () => r.cdp.of('Input.dispatchKeyEvent').map((c) => c.params)
const typed = () => r.cdp.of('Input.insertText').map((c) => c.params.text)
const click = (x: number, y: number, count = 1): BrowserEventT => ({ type: 'click', x, y, button: 'left', count })
const text = (s: string): BrowserEventT => ({ type: 'text', s })
/** Sends a last marker and waits for it at Chrome: everything sent before it has arrived. */
async function barrier(id: string, n: number) {
  r.input(id, text('END'), n)
  await until(() => typed().includes('END'), 'the marker')
}

describe('input is aimed at the picture the page has drawn', () => {
  /** Sends one more picture, with the clock past the frame rate's gap. */
  const another = async (id: string, w: number, h: number, tab?: string) => {
    const before = r.frames(id).length
    r.clock.advance(100)
    r.cdp.paint(fakeJpeg(w, h), tab)
    await until(() => r.frames(id).length === before + 1, 'another picture')
    return r.frames(id).at(-1)?.seq as number
  }

  test('a picture sent and not yet drawn does not move where a click lands', async () => {
    r = rig()
    const id = await r.shown() // 640x400, drawn
    const seq = await another(id, 320, 200)
    r.input(id, click(100, 50))
    await until(() => mouse().length === 2, 'the click')
    expect(mouse()[0]).toMatchObject({ x: 200, y: 100 })
    r.service.ack(id, seq)
    r.input(id, click(100, 50))
    await until(() => mouse().length === 4, 'the second click')
    expect(mouse()[2]).toMatchObject({ x: 400, y: 200 })
  })

  test('with nothing drawn yet, the pointer and the keys do nothing', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.paint(fakeJpeg(640, 400))
    await until(() => r.frames(id).length === 1, 'the picture')
    r.input(id, click(1, 1))
    r.input(id, text('early'))
    r.service.ack(id, 1)
    await barrier(id, 3)
    expect(mouse()).toEqual([])
    expect(typed()).toEqual(['END'])
  })

  test('after the agent switches tabs, nothing aimed at the old picture reaches the new one until it is drawn', async () => {
    r = rig()
    const id = await r.shown()
    const next = r.cdp.openTab('https://example.com/next', 'Next')
    await until(() => r.cdp.casting(next).length === 1, 'the new tab')
    const seq = await another(id, 640, 400, next)
    // the page still shows the first tab: its clicks, keys and address bar were meant for that one
    r.input(id, click(1, 1))
    r.input(id, text('wrong tab'))
    r.input(id, { type: 'key', key: 'a', code: 'KeyA', mods: [], down: true })
    r.input(id, { type: 'nav', url: 'https://example.com/elsewhere' })
    r.input(id, { type: 'reload' })
    r.input(id, { type: 'back' })
    r.service.ack(id, seq)
    await barrier(id, 7)
    expect(mouse()).toEqual([])
    expect(keys()).toEqual([])
    expect(typed()).toEqual(['END'])
    expect(r.cdp.of('Page.navigate')).toEqual([])
    expect(r.cdp.of('Page.reload')).toEqual([])
    expect(r.cdp.of('Page.getNavigationHistory')).toEqual([])
  })

  test('a tab that has fallen behind the front one takes nothing while the view is still moving', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    const id = await r.shown()
    r.cdp.quiet = true
    // one reading says the other tab is in front; the move's own reading is never answered
    r.cdp.hangAfter.set('Target.getTargets', 1)
    const readings = r.cdp.of('Target.getTargets').length
    r.cdp.show('TAB2')
    r.clock.advance(500)
    await until(() => r.cdp.of('Target.getTargets').length === readings + 2, 'the move under way')
    r.input(id, click(1, 1))
    r.input(id, text('behind'))
    r.input(id, { type: 'reload' })
    r.input(id, { type: 'tab', op: 'close', tab_id: 'TAB2' }) // the tab strip still works: it names its tab
    await until(() => r.cdp.of('Target.closeTarget').length === 1, 'the close')
    expect(mouse()).toEqual([])
    expect(typed()).toEqual([])
    expect(r.cdp.of('Page.reload')).toEqual([])
  })

  test('the address bar works on a tab the owner has just chosen, before its picture', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'tab', op: 'new' })
    await until(() => r.cdp.casting('TAB2').length === 1, 'the new tab')
    r.input(id, { type: 'nav', url: 'https://example.com/typed' })
    await until(() => r.cdp.of('Page.navigate').length === 1, 'the address')
    expect(r.cdp.of('Page.navigate')[0]?.sessionId).toBe(r.cdp.casting('TAB2')[0])
  })
})

describe('the pointer', () => {
  test('a click is a press and a release at the page position, with its count', async () => {
    r = rig()
    const id = await r.shown() // 640x400 pictures of a 1280x800 page
    r.input(id, click(100, 50))
    r.input(id, click(100, 50, 2))
    await until(() => mouse().length === 4, 'two clicks')
    expect(mouse()).toEqual(
      [1, 1, 2, 2].map((clickCount, i) => ({
        type: i % 2 ? 'mouseReleased' : 'mousePressed',
        x: 200,
        y: 100,
        button: 'left',
        clickCount,
      })),
    )
    expect(r.cdp.of('Input.dispatchMouseEvent')[0]?.sessionId).toBe(r.cdp.casting()[0])
  })

  test('a click made with modifiers carries them (CDP bits) on the press and the release, for every button', async () => {
    r = rig()
    const id = await r.shown()
    for (const button of ['left', 'middle', 'right'] as const)
      r.input(id, { type: 'click', x: 100, y: 50, button, count: 1, mods: ['meta', 'shift'] })
    r.input(id, { type: 'click', x: 100, y: 50, button: 'left', count: 1, mods: ['alt', 'ctrl'] })
    r.input(id, click(100, 50))
    await until(() => mouse().length === 10, 'five clicks')
    const pair = (button: string, modifiers?: number) =>
      ['mousePressed', 'mouseReleased'].map((type) => ({
        type,
        x: 200,
        y: 100,
        button,
        clickCount: 1,
        ...(modifiers === undefined ? {} : { modifiers }),
      }))
    // meta (4) + shift (8) = 12; alt (1) + ctrl (2) = 3; no mods: no field at all
    expect(mouse()).toEqual([
      ...pair('left', 12),
      ...pair('middle', 12),
      ...pair('right', 12),
      ...pair('left', 3),
      ...pair('left'),
    ])
  })

  test('scales by the picture the page is showing, each axis, less the top offset, and stays on the page', async () => {
    r = rig()
    const id = await r.open()
    r.cdp.paint(fakeJpeg(320, 160), undefined, { deviceWidth: 960, deviceHeight: 640, offsetTop: 10 })
    await until(() => r.frames(id).length === 1, 'the picture')
    r.service.ack(id, 1)
    r.input(id, { type: 'move', x: 100, y: 50 })
    r.input(id, { type: 'move', x: 4000, y: 0 })
    await until(() => mouse().length === 2, 'two moves')
    expect(mouse()).toEqual([
      { type: 'mouseMoved', x: 300, y: 190, button: 'none' },
      { type: 'mouseMoved', x: 959, y: 0, button: 'none' },
    ])
  })

  test('a drag is a press, moves with the button held, and a release', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'down', x: 10, y: 10, button: 'left' })
    r.input(id, { type: 'move', x: 20, y: 10 })
    r.input(id, { type: 'up', x: 30, y: 10, button: 'left' })
    r.input(id, { type: 'move', x: 40, y: 10 })
    await until(() => mouse().length === 4, 'the drag')
    expect(mouse()).toEqual([
      { type: 'mousePressed', x: 20, y: 20, button: 'left', buttons: 1, clickCount: 1 },
      { type: 'mouseMoved', x: 40, y: 20, button: 'left', buttons: 1 },
      { type: 'mouseReleased', x: 60, y: 20, button: 'left', buttons: 0, clickCount: 1 },
      { type: 'mouseMoved', x: 80, y: 20, button: 'none' },
    ])
  })

  test('a button still held when the view ends or changes tab is let go there', async () => {
    for (const how of ['close', 'tab'] as const) {
      r = rig()
      const id = await r.shown()
      const first = r.cdp.casting()[0]
      r.input(id, { type: 'down', x: 10, y: 10, button: 'right' }, 1)
      await until(() => mouse().length === 1, `the press (${how})`)
      if (how === 'close') r.service.close(id, DEVICE)
      else r.cdp.openTab('https://example.com/next')
      await until(() => mouse().length === 2, `the release (${how})`)
      expect(r.cdp.of('Input.dispatchMouseEvent')[1]).toMatchObject({
        sessionId: first,
        params: { type: 'mouseReleased', x: 20, y: 20, button: 'right', buttons: 0 },
      })
      if (how === 'close') await r.stop()
    }
  })

  test('a wheel scrolls by the scaled distance', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'wheel', x: 10, y: 20, dx: 0, dy: -60 })
    await until(() => mouse().length === 1, 'the wheel')
    expect(mouse()[0]).toEqual({ type: 'mouseWheel', x: 20, y: 40, deltaX: 0, deltaY: -120 })
  })

  test('before any picture, a click does nothing and the address bar still works', async () => {
    r = rig()
    const id = await r.open()
    r.input(id, click(1, 1), 1)
    r.input(id, { type: 'nav', url: 'https://example.com/go' }, 2)
    await until(() => r.cdp.of('Page.navigate').length === 1, 'the navigation')
    expect(mouse()).toEqual([])
  })

  test('after the tab changed, nothing aimed at the old picture lands on the new tab', async () => {
    r = rig()
    const id = await r.shown()
    const next = r.cdp.openTab('https://example.com/next')
    await until(() => r.cdp.casting(next).length === 1 && r.cdp.casting('TAB1').length === 0, 'the new tab')
    r.input(id, click(10, 10), 1)
    r.input(id, text('secret'), 2)
    r.input(id, { type: 'key', key: 'Enter', code: 'Enter', mods: [], down: true }, 3)
    r.clock.advance(100)
    r.cdp.paint(fakeJpeg(640, 400))
    await until(() => r.frames(id).length === 2, 'the new tab’s picture')
    r.service.ack(id, 2)
    await barrier(id, 4)
    expect(mouse()).toEqual([])
    expect(keys()).toEqual([])
    expect(typed()).toEqual(['END'])
  })
})

describe('the keyboard', () => {
  test('text is inserted; a key goes down and up with its key code', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, text('héllo'))
    for (const down of [true, false]) r.input(id, { type: 'key', key: 'Backspace', code: 'Backspace', mods: [], down })
    for (const down of [true, false]) r.input(id, { type: 'key', key: 'Enter', code: 'Enter', mods: [], down })
    await until(() => keys().length === 4, 'four key events')
    expect(typed()).toEqual(['héllo'])
    expect(keys()).toEqual([
      { type: 'rawKeyDown', key: 'Backspace', code: 'Backspace', modifiers: 0, windowsVirtualKeyCode: 8 },
      { type: 'keyUp', key: 'Backspace', code: 'Backspace', modifiers: 0, windowsVirtualKeyCode: 8 },
      { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13, text: '\r' },
      { type: 'keyUp', key: 'Enter', code: 'Enter', modifiers: 0, windowsVirtualKeyCode: 13 },
    ])
  })

  test('each modifier is told to the page', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'key', key: 'Tab', code: 'Tab', mods: ['alt', 'ctrl', 'meta', 'shift'], down: true })
    r.input(id, { type: 'key', key: 'z', code: 'KeyZ', mods: ['meta', 'shift'], down: true })
    await until(() => keys().length === 2, 'two key events')
    expect(keys().map((k) => k.modifiers)).toEqual([15, 12])
    expect(keys()[1]?.commands).toEqual(['redo'])
  })

  test('a shortcut types nothing and names the editing command', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'key', key: 'a', code: 'KeyA', mods: ['meta'], down: true })
    r.input(id, { type: 'key', key: 'A', code: 'KeyA', mods: ['shift'], down: true })
    await until(() => keys().length === 2, 'two key events')
    expect(keys()).toEqual([
      {
        type: 'rawKeyDown',
        key: 'a',
        code: 'KeyA',
        modifiers: 4,
        windowsVirtualKeyCode: 65,
        commands: ['selectAll'],
      },
      { type: 'keyDown', key: 'A', code: 'KeyA', modifiers: 8, windowsVirtualKeyCode: 65, text: 'A' },
    ])
  })
})

describe('the owner closing a view', () => {
  const key = (k: string, down: boolean, mods: Array<'shift'> = []): BrowserEventT => ({
    type: 'key',
    key: k,
    code: k === 'Shift' ? 'ShiftLeft' : `Key${k.toUpperCase()}`,
    mods,
    down,
  })
  const isUp = (p: Record<string, unknown>) => p.type === 'keyUp'

  test('waits for the inputs already received, so the key-ups sent just before it are carried out', async () => {
    r = rig()
    const id = await r.shown()
    r.cdp.holding.add('Input.dispatchKeyEvent')
    r.input(id, key('Shift', true, ['shift']))
    r.input(id, key('Shift', false))
    r.service.close(id, DEVICE)
    expect(r.closed(id)).toEqual([]) // not yet: the Chrome has not answered
    r.input(id, key('a', true)) // after the close was received: taken by nobody
    r.cdp.holding.clear()
    r.cdp.release()
    await until(() => r.closed(id).length === 1, 'the close')
    expect(r.closed(id)).toEqual(['ended'])
    expect(keys().map((k) => `${k.key}:${isUp(k)}`)).toEqual(['Shift:false', 'Shift:true'])
  })

  test('a Chrome that never answers does not hold the close past BROWSER_CLOSE_WAIT_MS', async () => {
    r = rig()
    const id = await r.shown()
    r.cdp.holding.add('Input.dispatchKeyEvent')
    r.input(id, key('Shift', false))
    r.service.close(id, DEVICE)
    r.clock.advance(BROWSER_CLOSE_WAIT_MS - 1)
    expect(r.closed(id)).toEqual([])
    r.clock.advance(1)
    expect(r.closed(id)).toEqual(['ended'])
    r.cdp.release()
  })

  test('a revoke and the viewer going away still end the view at once', async () => {
    r = rig()
    const id = await r.shown()
    r.cdp.holding.add('Input.dispatchKeyEvent')
    r.input(id, key('Shift', false))
    r.service.endDevice(DEVICE)
    expect(r.closed(id)).toEqual(['refused'])
    r.cdp.release()
    r = rig()
    const second = await r.shown()
    r.cdp.holding.add('Input.dispatchKeyEvent')
    r.input(second, key('Shift', false))
    r.service.viewerGone(second)
    r.service.input({ view_id: second, n: 2, ev: key('a', true) }, DEVICE)
    expect(r.closed(second)).toEqual([]) // nobody is told, and the view is gone
    r.cdp.release()
  })

  test('a view that is closing does not count against the limit: the owner can reopen at once, with a second device watching', async () => {
    r = rig()
    const first = await r.shown()
    await r.open(vid(), OTHER) // a second device watching: two views are open
    r.cdp.holding.add('Input.dispatchKeyEvent')
    r.input(first, key('Shift', false))
    r.service.close(first, DEVICE) // Chrome is slow: the close is waiting
    const again = await r.open(vid(), DEVICE)
    expect(r.closed(again)).toEqual([])
    r.cdp.holding.clear()
    r.cdp.release()
  })

  test('another device cannot close it, and a second close is nothing', async () => {
    r = rig()
    const id = await r.shown()
    r.service.close(id, OTHER)
    r.cdp.holding.add('Input.dispatchKeyEvent')
    r.input(id, key('Shift', false))
    r.service.close(id, DEVICE)
    r.service.close(id, DEVICE)
    r.cdp.holding.clear()
    r.cdp.release()
    await until(() => r.closed(id).length === 1, 'the close')
    r.clock.advance(BROWSER_CLOSE_WAIT_MS * 2)
    expect(r.closed(id)).toEqual(['ended'])
  })
})

describe('the address bar and the tabs', () => {
  test('nav, reload, back and forward', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'nav', url: 'https://example.com/go' })
    r.input(id, { type: 'reload' })
    r.input(id, { type: 'back' })
    await until(() => r.cdp.of('Page.navigateToHistoryEntry').length === 1, 'back')
    r.input(id, { type: 'forward' })
    await until(() => r.cdp.of('Page.navigateToHistoryEntry').length === 2, 'forward')
    expect(r.cdp.of('Page.navigate')[0]?.params).toEqual({ url: 'https://example.com/go' })
    expect(r.cdp.of('Page.reload')).toHaveLength(1)
    expect(r.cdp.of('Page.navigateToHistoryEntry').map((c) => c.params.entryId)).toEqual([11, 12])
  })

  test('two quick Backs go back twice: each reads the history the one before it left', async () => {
    r = rig()
    const id = await r.shown()
    r.cdp.history = { currentIndex: 3, entries: [{ id: 10 }, { id: 11 }, { id: 12 }, { id: 13 }] }
    r.input(id, { type: 'back' })
    r.input(id, { type: 'back' })
    await until(() => r.cdp.of('Page.navigateToHistoryEntry').length === 2, 'two Backs')
    expect(r.cdp.of('Page.navigateToHistoryEntry').map((c) => c.params.entryId)).toEqual([12, 11])
  })

  test('an input sent right after choosing a tab waits for the move: it never lands on the tab being left', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    const id = await r.shown()
    r.input(id, { type: 'tab', op: 'select', tab_id: 'TAB2' })
    r.input(id, click(10, 10))
    r.input(id, { type: 'nav', url: 'https://example.com/here' })
    await until(() => r.cdp.of('Page.navigate').length === 1, 'the address on the new tab')
    expect(r.cdp.casting('TAB2')).toHaveLength(1)
    expect(mouse()).toEqual([])
  })

  test('back at the start of the history goes nowhere', async () => {
    r = rig()
    const id = await r.shown()
    r.cdp.history = { currentIndex: 0, entries: [{ id: 11 }] }
    r.input(id, { type: 'back' }, 1)
    await until(() => r.cdp.of('Page.getNavigationHistory').length === 1, 'the look')
    await barrier(id, 2)
    expect(r.cdp.of('Page.navigateToHistoryEntry')).toEqual([])
  })

  test('never opens anything but a web address, even past the schema', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'nav', url: 'file:///etc/passwd' }, 1)
    await barrier(id, 2)
    expect(r.cdp.of('Page.navigate')).toEqual([])
  })

  test('select, new and close a tab', async () => {
    r = rig([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }])
    const id = await r.shown()
    r.input(id, { type: 'tab', op: 'select', tab_id: 'TAB2' })
    await until(() => r.cdp.casting('TAB2').length === 1, 'the second tab')
    r.input(id, { type: 'tab', op: 'new' })
    await until(() => r.cdp.tabs.length === 3 && r.cdp.casting(r.cdp.active).length === 1, 'the new tab')
    r.input(id, { type: 'tab', op: 'close', tab_id: 'TAB1' })
    await until(() => r.cdp.tabs.length === 2, 'closed')
    expect(r.cdp.of('Target.activateTarget')[0]?.params).toEqual({ targetId: 'TAB2' })
    expect(r.cdp.of('Target.createTarget')[0]?.params).toEqual({ url: 'about:blank' })
    expect(r.cdp.of('Target.closeTarget')[0]?.params).toEqual({ targetId: 'TAB1' })
  })

  test('a tab id that is not an open page does nothing', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, { type: 'tab', op: 'close', tab_id: 'NOPE' }, 1)
    r.input(id, { type: 'tab', op: 'select', tab_id: 'NOPE' }, 2)
    await barrier(id, 3)
    expect(r.cdp.of('Target.closeTarget')).toEqual([])
    expect(r.cdp.of('Target.activateTarget')).toEqual([])
  })
})

describe('at most once', () => {
  test('a repeated or older n does nothing', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, text('one'), 1)
    r.input(id, text('again'), 1)
    r.input(id, text('two'), 2)
    r.input(id, text('older'), 1)
    await barrier(id, 3)
    expect(typed()).toEqual(['one', 'two', 'END'])
    expect(r.closed(id)).toEqual([])
  })

  test('a skipped n does nothing and ends the view', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, text('one'), 1)
    await until(() => typed().length === 1, 'the first')
    r.input(id, text('gap'), 3)
    expect(r.closed(id)).toEqual(['refused'])
    r.input(id, text('late'), 2)
    await until(() => r.cdp.connections === 0, 'Chrome let go')
    expect(typed()).toEqual(['one'])
  })

  test('another device cannot type into a view, and uses no n', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, text('theirs'), 1, OTHER)
    await barrier(id, 1)
    expect(typed()).toEqual(['END'])
  })

  test('what is typed or opened is never logged', async () => {
    r = rig()
    const id = await r.shown()
    r.input(id, text('hunter2-password'), 1)
    r.input(id, { type: 'nav', url: 'https://example.com/?token=sekrit' }, 2)
    r.input(id, text('gap-secret'), 9)
    await until(() => r.cdp.connections === 0, 'done')
    expect(r.logs.join('\n')).not.toMatch(/hunter2|sekrit|gap-secret/)
  })
})
