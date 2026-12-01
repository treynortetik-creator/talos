// What leaves the page is made to fit the protocol's strict `ev` before it is sent: coordinates are whole numbers inside the frame's
// limits, a wheel turn is bounded, a key's names are cut to the longest the protocol takes, and an event that cannot be made to fit
// (a tab with no id, an address the Mac would refuse) is dropped here, so nothing the Mac would reject is ever put on the socket.
import {
  BROWSER_CLICK_MAX_COUNT,
  BROWSER_KEY_MAX,
  BROWSER_SIZE_MAX,
  BROWSER_TEXT_MAX,
  BROWSER_WHEEL_MAX,
  BrowserTabId,
  isBrowserNavUrl,
} from '@talos-app/protocol'
import type { BrowserEv } from './types.ts'

const within = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(n) ? n : 0)))
const coord = (n: number) => within(n, 0, BROWSER_SIZE_MAX)
const wheel = (n: number) => within(n, -BROWSER_WHEEL_MAX, BROWSER_WHEEL_MAX)
const name = (s: string) => [...s].slice(0, BROWSER_KEY_MAX).join('')

/** `ev` as the protocol takes it, or null when it cannot be made to fit. */
export function fitEvent(ev: BrowserEv): BrowserEv | null {
  switch (ev.type) {
    case 'click':
      return { ...ev, x: coord(ev.x), y: coord(ev.y), count: within(ev.count, 1, BROWSER_CLICK_MAX_COUNT) }
    case 'down':
    case 'up':
    case 'move':
      return { ...ev, x: coord(ev.x), y: coord(ev.y) }
    case 'wheel':
      return { ...ev, x: coord(ev.x), y: coord(ev.y), dx: wheel(ev.dx), dy: wheel(ev.dy) }
    case 'key': {
      const key = name(ev.key)
      const code = name(ev.code) || key
      return key ? { ...ev, key, code } : null
    }
    case 'text':
      return ev.s.length > 0 && ev.s.length <= BROWSER_TEXT_MAX ? ev : null
    case 'nav':
      return isBrowserNavUrl(ev.url) ? ev : null
    case 'tab':
      if (ev.op === 'new') return { type: 'tab', op: 'new' }
      return ev.tab_id !== undefined && BrowserTabId.safeParse(ev.tab_id).success ? ev : null
    default:
      return ev
  }
}
