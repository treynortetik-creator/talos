// The browser panel's input (src/browser/input.ts, view.ts): each event as the DevTools calls it becomes, frame pixels scaled to
// the page's, and at most once.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import type { BrowserEventT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { fakeJpeg } from './fake-cdp.ts'
import { DEVICE, rig, until } from './rig.ts'

setDefaultTimeout(t(60_000))
let r: ReturnType<typeof rig>
afterEach(() => r?.stop())
function shown() {
  r = rig()
  return r.shown()
}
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
  test('after the agent switches tabs, nothing aimed at the old picture reaches the new one until it is drawn', async () => {
    const id = await shown()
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
    for (const method of ['Page.navigate', 'Page.reload', 'Page.getNavigationHistory'])
      expect(r.cdp.of(method)).toEqual([])
  })
})
describe('the owner closing a view', () => {
  const key = (key: string, down: boolean, mods: Array<'shift'> = []): BrowserEventT => {
    const code = key === 'Shift' ? 'ShiftLeft' : `Key${key.toUpperCase()}`
    return { type: 'key', key, code, mods, down }
  }
  const isUp = (p: Record<string, unknown>) => p.type === 'keyUp'
  test('waits for the inputs already received, so the key-ups sent just before it are carried out', async () => {
    const id = await shown()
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
})
describe('the address bar and the tabs', () => {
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
  test('never opens anything but a web address, even past the schema', async () => {
    const id = await shown()
    r.input(id, { type: 'nav', url: 'file:///etc/passwd' }, 1)
    await barrier(id, 2)
    expect(r.cdp.of('Page.navigate')).toEqual([])
  })
})
describe('at most once', () => {
  test('what is typed or opened is never logged', async () => {
    const id = await shown()
    r.input(id, text('hunter2-password'), 1)
    r.input(id, { type: 'nav', url: 'https://example.com/?token=sekrit' }, 2)
    r.input(id, text('gap-secret'), 9)
    await until(() => r.cdp.connections === 0, 'done')
    expect(r.logs.join('\n')).not.toMatch(/hunter2|sekrit|gap-secret/)
  })
})
