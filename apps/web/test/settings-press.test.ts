// The Mac app's script in the page (ProtectedInputScript.swift) says which marked row of Settings a person pressed. The page's own clicks
// never count: not `click()`, not a label, not an Enter or Space it sends, not in the middle of a person's press somewhere else.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

type Stamp = (origin: string, type: string, token: number, keyCode: number) => void

it("only a person's press that begins and ends on a marked row is told to the Mac app", () => {
  const swift = readFileSync('apps/desktop/Sources/TalosDesktopCore/ProtectedInputScript.swift', 'utf8')
  // jsdom's events are never trusted; what WebKit calls trusted is asked in the real window (SyntheticInputGuiTests)
  const script = swift.split('#"""')[1]?.split('"""#')[0]?.replace('REQUIRE_TRUSTED = true', 'REQUIRE_TRUSTED = false')
  const told: unknown[] = []
  Object.assign(window, { webkit: { messageHandlers: { talosGuard: { postMessage: (m: unknown) => told.push(m) } } } })
  new Function(script ?? '')()
  const stamp = (window as unknown as { __talosGuardStamp: Stamp }).__talosGuardStamp
  document.body.innerHTML = `<button id="row" data-talos-setting="auto_update"></button><button id="other"></button>
    <label id="tied" for="box"></label><label id="wrap"><input type="checkbox" id="box" data-talos-setting="auto_update"></label><div id="host"></div>`
  const el = (id: string) => document.getElementById(id) as HTMLElement
  const inner = el('host').attachShadow({ mode: 'open' })
  inner.innerHTML = '<label><input type="checkbox" data-talos-setting="auto_update"></label>'
  const mouse = (id: string, type: string, who = 'human') => {
    stamp(who, type === 'mousedown' ? 'leftMouseDown' : 'leftMouseUp', 0, 0)
    el(id).dispatchEvent(new MouseEvent(type, { bubbles: true, detail: 1 }))
  }
  const key = (id: string, type: string, who = 'human') => {
    stamp(who, type === 'keydown' ? 'keyDown' : 'keyUp', 0, 49)
    el(id).dispatchEvent(new KeyboardEvent(type, { bubbles: true, key: ' ' }))
  }
  const presses = (...acts: Array<() => void>) => {
    told.length = 0
    for (const act of acts) act()
    return told.filter((m) => (m as { setting?: string }).setting === 'auto_update').length
  }
  const click = (id: string, who?: string) => {
    mouse(id, 'mousedown', who)
    mouse(id, 'mouseup', who)
    mouse(id, 'click', who)
  }
  const scriptedClicks = () => {
    for (const id of ['row', 'tied', 'wrap', 'box']) el(id).click()
    inner.querySelector('label')?.click()
  }
  const scriptedKeys = () => {
    for (const k of ['Enter', ' '])
      for (const t of ['keydown', 'keyup']) el('row').dispatchEvent(new KeyboardEvent(t, { bubbles: true, key: k }))
    el('row').click()
  }
  expect(presses(() => click('row'))).toBe(1)
  expect(told[0]).toEqual({ aimed: true }) // before the click: the press vouches for no Run
  const space = (id: string, who?: string) => [() => key(id, 'keydown', who), () => key(id, 'keyup', who)] as const
  const [down, up] = space('row')
  expect(presses(down, up, () => el('row').click())).toBe(1)
  expect(presses(scriptedClicks, scriptedKeys)).toBe(0)
  expect(presses(() => click('other'), scriptedClicks, scriptedKeys)).toBe(0)
  const [otherDown, otherUp] = space('other')
  expect(presses(otherDown, scriptedClicks, otherUp, scriptedClicks)).toBe(0)
  const slideIn = [() => mouse('other', 'mousedown'), () => mouse('row', 'mouseup'), () => mouse('row', 'click')]
  expect(presses(...slideIn)).toBe(0)
  expect(presses(() => click('row', 'synthetic'))).toBe(0)
  expect(presses(...space('row', 'synthetic'), () => el('row').click())).toBe(0)
})
