// What one owner input becomes at the browser. The caller (view.ts) has already checked that this input may be taken at all
// (signed, fresh, unseen, the opening device, the next n). Positions arrive as pixels of the picture the page has drawn and are
// scaled to the page's CSS pixels. Pointer, key and text input go only to the tab that picture was of, and nothing meant for a
// tab (those, an address, back, forward, reload) is carried out once that tab is no longer the one in front. The commands of one input
// are written in order before this returns its promise, so a later input never overtakes it on the connection. Nothing here is
// logged: what is typed, and where, is the owner's.
import { type BrowserEventT, isBrowserNavUrl } from '@talos-app/protocol'
import type { Cdp } from './cdp.ts'

/** The picture the page is showing: its tab, its size, and the page's size in CSS pixels when it was taken. */
export type Geometry = {
  tabId: string
  w: number
  h: number
  deviceWidth: number
  deviceHeight: number
  offsetTop: number
}

/** The buttons a view holds down (a drag), as CDP's bit set, and where the pointer was last. */
export type Pointer = { buttons: number; x: number; y: number }
type Button = 'left' | 'middle' | 'right'
export const BUTTON_BITS: Record<Button, number> = { left: 1, right: 2, middle: 4 }
const BUTTONS = Object.keys(BUTTON_BITS) as Button[]

/** Lets go of every button still held, on the page it was pressed on: a view that leaves must not leave a drag running. */
export function releaseButtons(cdp: Cdp, sessionId: string, pointer: Pointer): void {
  for (const button of BUTTONS) {
    if (!(pointer.buttons & BUTTON_BITS[button])) continue
    pointer.buttons &= ~BUTTON_BITS[button]
    const { x, y, buttons } = pointer
    cdp
      .send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons, clickCount: 1 }, sessionId)
      .catch(() => {})
  }
}

export type InputTarget = {
  pointer: Pointer
  /** The session of the view on the tab it is showing. */
  sessionId: string
  tabId: string
  geometry: Geometry | null
  /** Another tab has come to the front and the view has not moved to it yet. */
  behind: boolean
  /** Whether an id names an open page. */
  isPage(tabId: string): boolean
}

/** A picture position as the page's own, kept on the page. */
export function toCss(g: Geometry, x: number, y: number): { x: number; y: number } {
  const clamp = (v: number, max: number) => Math.min(Math.max(0, Math.round(v)), Math.max(0, max - 1))
  return {
    x: clamp((x * g.deviceWidth) / g.w, g.deviceWidth),
    y: clamp((y * g.deviceHeight) / g.h - g.offsetTop, g.deviceHeight),
  }
}

/** The key codes Chrome needs for a key to do anything beyond typing. */
const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  CapsLock: 20,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Meta: 91,
}
for (let i = 1; i <= 12; i++) KEY_CODES[`F${i}`] = 111 + i

function keyCode(key: string, code: string): number | undefined {
  if (Object.hasOwn(KEY_CODES, key)) return KEY_CODES[key]
  // a letter or digit by its physical key, so a shortcut works whatever the layout prints
  const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code)
  const ch = m ? (m[1] ?? m[2]) : /^[a-z0-9]$/i.test(key) ? key.toUpperCase() : undefined
  return ch ? ch.charCodeAt(0) : undefined
}

/** CDP's modifier bits. */
const MOD_BITS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const
const modBits = (mods: readonly (keyof typeof MOD_BITS)[]): number => mods.reduce((bits, m) => bits | MOD_BITS[m], 0)
/** Headless Chrome on a Mac does no editing from a shortcut by itself: the command is named. */
const EDITING: Record<string, string> = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo' }

function keyParams(ev: Extract<BrowserEventT, { type: 'key' }>): Record<string, unknown> {
  const modifiers = modBits(ev.mods)
  const shortcut = ev.mods.includes('ctrl') || ev.mods.includes('meta')
  const text =
    !ev.down || shortcut ? undefined : ev.key === 'Enter' ? '\r' : [...ev.key].length === 1 ? ev.key : undefined
  const vk = keyCode(ev.key, ev.code)
  let command = ev.down && shortcut ? EDITING[ev.key.toLowerCase()] : undefined
  if (command === 'undo' && ev.mods.includes('shift')) command = 'redo'
  return {
    type: !ev.down ? 'keyUp' : text === undefined ? 'rawKeyDown' : 'keyDown',
    key: ev.key,
    code: ev.code,
    modifiers,
    ...(vk === undefined ? {} : { windowsVirtualKeyCode: vk }),
    ...(text === undefined ? {} : { text }),
    ...(command ? { commands: [command] } : {}),
  }
}

/** Carries one input out. Resolves with the tab the owner asked to look at, when the input chose one. */
export async function applyInput(cdp: Cdp, at: InputTarget, ev: BrowserEventT): Promise<{ show?: string }> {
  const page = (method: string, params: Record<string, unknown> = {}) => cdp.send(method, params, at.sessionId)
  // aimed at what the owner saw: dropped when the tab in front is not the one they have a picture of
  const moved = at.behind || (at.geometry !== null && at.geometry.tabId !== at.tabId)
  if (moved && (ev.type === 'nav' || ev.type === 'back' || ev.type === 'forward' || ev.type === 'reload')) return {}
  const seen = moved ? null : at.geometry
  const mouse = (type: string, x: number, y: number, more: Record<string, unknown>) =>
    page('Input.dispatchMouseEvent', { type, ...toCss(seen as Geometry, x, y), ...more })
  switch (ev.type) {
    case 'point':
      return {} // handled by the view without dispatching input
    case 'click': {
      if (!seen) return {}
      // the modifiers held (Cmd-click, Shift-click) go on the press and the release; none held, no field
      const modifiers = modBits(ev.mods ?? [])
      const more = { button: ev.button, clickCount: ev.count, ...(modifiers ? { modifiers } : {}) }
      await Promise.all([mouse('mousePressed', ev.x, ev.y, more), mouse('mouseReleased', ev.x, ev.y, more)])
      return {}
    }
    case 'down':
    case 'up': {
      if (!seen) return {}
      const bit = BUTTON_BITS[ev.button]
      const buttons = ev.type === 'down' ? at.pointer.buttons | bit : at.pointer.buttons & ~bit
      Object.assign(at.pointer, { buttons, ...toCss(seen, ev.x, ev.y) })
      const type = ev.type === 'down' ? 'mousePressed' : 'mouseReleased'
      await mouse(type, ev.x, ev.y, { button: ev.button, buttons, clickCount: 1 })
      return {}
    }
    case 'move': {
      if (!seen) return {}
      const { buttons } = at.pointer
      Object.assign(at.pointer, toCss(seen, ev.x, ev.y))
      const button = BUTTONS.find((b) => buttons & BUTTON_BITS[b]) ?? 'none'
      await mouse('mouseMoved', ev.x, ev.y, { button, ...(buttons ? { buttons } : {}) })
      return {}
    }
    case 'wheel':
      if (seen)
        await mouse('mouseWheel', ev.x, ev.y, {
          deltaX: Math.round((ev.dx * seen.deviceWidth) / seen.w),
          deltaY: Math.round((ev.dy * seen.deviceHeight) / seen.h),
        })
      return {}
    case 'key':
      if (seen) await page('Input.dispatchKeyEvent', keyParams(ev))
      return {}
    case 'text':
      if (seen) await page('Input.insertText', { text: ev.s })
      return {}
    case 'nav':
      // the frame's schema refuses anything else; said again here, where the address is used
      if (isBrowserNavUrl(ev.url)) await page('Page.navigate', { url: ev.url })
      return {}
    case 'reload':
      await page('Page.reload')
      return {}
    case 'back':
    case 'forward': {
      const h = (await page('Page.getNavigationHistory')) as { currentIndex: number; entries: Array<{ id: number }> }
      const entry = h.entries[h.currentIndex + (ev.type === 'back' ? -1 : 1)]
      if (entry) await page('Page.navigateToHistoryEntry', { entryId: entry.id })
      return {}
    }
    case 'tab': {
      if (ev.op === 'new') {
        const made = (await cdp.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string }
        return { show: made.targetId }
      }
      if (!ev.tab_id || !at.isPage(ev.tab_id)) return {}
      if (ev.op === 'close') {
        await cdp.send('Target.closeTarget', { targetId: ev.tab_id })
        return {}
      }
      await cdp.send('Target.activateTarget', { targetId: ev.tab_id })
      return { show: ev.tab_id }
    }
  }
}
