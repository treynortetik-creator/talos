// The Mac app's script in the page (ProtectedInputScript.swift) says which marked row of Settings a person pressed. The page's own clicks
// never count: not `click()`, not a label, not an Enter or Space it sends, not in the middle of a person's press somewhere else.
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

type Stamp = (origin: string, type: string, token: number, keyCode: number) => void

it("only a person's press that begins and ends on a marked control is told to the Mac app", async () => {
  const swift = readFileSync('apps/desktop/Sources/TalosDesktopCore/ProtectedInputScript.swift', 'utf8')
  // jsdom's events are never trusted; what WebKit calls trusted is asked in the real window (SyntheticInputGuiTests)
  const script = swift.split('#"""')[1]?.split('"""#')[0]?.replace('REQUIRE_TRUSTED = true', 'REQUIRE_TRUSTED = false')
  const told: unknown[] = []
  const copies: unknown[] = []
  const reply = Promise.withResolvers<string>()
  const talosGuard = { postMessage: (m: unknown) => told.push(m) && reply.promise }
  const talosCopy = { postMessage: (m: unknown) => copies.push(m) }
  Object.assign(window, { webkit: { messageHandlers: { talosGuard, talosCopy } } })
  new Function(script ?? '')()
  const stamp = (window as unknown as { __talosGuardStamp: Stamp }).__talosGuardStamp
  document.body.innerHTML = `<button id="row" data-talos-setting="auto_update"></button><button id="other"></button>
    <button id="file" data-talos-copy="a" data-name="notes.txt" data-talos-protected></button><label id="tied" for="box"></label><label id="wrap"><input type="checkbox" id="box" data-talos-setting="auto_update"></label><div id="host"></div>`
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
    for (const type of ['mousedown', 'mouseup', 'click']) mouse(id, type, who)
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
  el('file').click()
  click('file', 'synthetic')
  mouse('file', 'mousedown')
  el('file').dataset.talosCopy = 'b'
  mouse('file', 'click')
  expect(copies).toEqual([])
  expect(presses(() => click('file'))).toBe(0)
  expect(told).toEqual([{ aimed: true }, { copy: 'b' }])
  expect(copies).toEqual([])
  reply.resolve('one')
  await reply.promise
  expect(copies).toEqual([{ id: 'b', name: 'notes.txt', text: null, request: 'one' }])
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
  // a trusted click that is no press is told as `asked`; a press, and a click of Talos's own screen tool, are not
  const asked = (act: () => void) => (
    presses(act), told.filter((m) => (m as { asked?: string }).asked === 'auto_update').length
  )
  const begun = (id: string) => (
    el(id).dispatchEvent(new MouseEvent('mousedown', { bubbles: true })), el('row').click()
  )
  expect(asked(() => (el('row').click(), begun('other')))).toBe(0)
  expect([asked(() => begun('row')), asked(() => click('row', 'synthetic')), asked(() => click('row'))]).toEqual([
    1, 1, 0,
  ])
  expect(asked(() => (stamp('synthetic', 'leftMouseUp', 7, 0), begun('row')))).toBe(0)
})
