// The Browser panel in fake mode (VITE_FAKE=1): a made-up browser that plays what the Mac's bridge would send, so the panel and its
// browser tests run with no relay. On `browser.open` it sends the tabs and two frames (tiny JPEGs made in code), then it records every
// `browser.input` it is sent, applies the ones a page would (nav, back, forward, reload, tabs) and answers with a new frame. Like the
// Mac it takes an input only when its n is the next: a duplicate does nothing, a gap ends the view. A test drives it through
// `client.fakeBrowser`: `inputs` is what it received, `sent` is every frame this page sent about the view, `lag` and `end` close the
// view, `failNextInput` refuses the next input on the way. Nothing is kept past the client.

import { BROWSER_JPEG_MAX_BYTES, type BrowserClosedWhy, b64urlEncode } from '@talos-app/protocol'
import type { BrowserEv, BrowserTab } from '../features/browser/types.ts'
import type { BrowserClient } from './browserClient.ts'
import { TalosClientError } from './client.ts'
import { makeJpeg } from './fakeJpeg.ts'

/** The size of the made-up page picture (whole 8-pixel blocks). */
export const FAKE_FRAME = { w: 160, h: 96 } as const
export const FAKE_HOME = 'https://example.com/'

export type FakeBrowser = BrowserClient & {
  /** Every frame this page sent about the view, in order (`browser.open`, `browser.close`, `browser.ack`, `browser.input`). */
  readonly sent: Array<Record<string, unknown>>
  /** What the made-up browser took as input, in order (only the next n is taken). */
  readonly inputs: Array<{ n: number; ev: BrowserEv }>
  /** The open tabs as the page was last told. */
  readonly tabs: BrowserTab[]
  /** The relay drops frames for this page: `browser.closed{lag}`. */
  lag(): void
  /** The view ends: `browser.closed{why}`. */
  end(why: BrowserClosedWhy, reason?: string): void
  /** The next input is refused on the way with this error code (default bad_frame): not taken, and an error names it a moment later. */
  failNextInput(code?: string): void
  /** The next open is answered with `browser.closed{why}`, with the Mac's reason when one is given. */
  refuseNext(why: BrowserClosedWhy, reason?: string): void
  /** The made-up Mac has no browser yet, and can install one of about this many megabytes: an open without `install` is refused
   *  with `installable_mb`; one with it starts a made-up install, driven by `installProgress`, `finishInstall` and `failInstall`. */
  needInstall(mb: number): void
  /** The made-up install has got this far (`browser.install{pct}`). */
  installProgress(pct: number): void
  /** The made-up install is done: the pending view opens (tabs and pictures). */
  finishInstall(): void
  /** The made-up install failed: `browser.closed{refused, reason, installable_mb}`. */
  failInstall(reason: string): void
  /** While true the made-up browser draws nothing new (a slow Mac). */
  holdFrames: boolean
}

type Tab = { id: string; history: string[]; at: number; title: string }

const titleOf = (url: string) => {
  try {
    return new URL(url).hostname || 'New tab'
  } catch {
    return 'New tab'
  }
}
// A sample page with a real label to point at. The test DOM without canvas support keeps the plain JPEG.
const plans = { x: 182, y: 220, w: 276, h: 60, words: 'Compare plans', role: 'button' }
function plansPage() {
  if (typeof document === 'undefined') return
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 384
  const ctx = canvas.getContext('2d')
  if (!ctx?.fillText) return
  ctx.fillStyle = '#f7f5ee'
  ctx.fillRect(0, 0, 640, 384)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#184c45'
  ctx.font = 'bold 38px Georgia'
  ctx.fillText('Garden club', 320, 126)
  ctx.font = '21px sans-serif'
  ctx.fillText('Choose a membership for the season.', 320, 172)
  ctx.fillRect(plans.x, plans.y, plans.w, plans.h)
  ctx.fillStyle = 'white'
  ctx.font = 'bold 23px sans-serif'
  ctx.fillText(plans.words, 320, 258)
  return canvas
    .toDataURL('image/jpeg', 0.95)
    .split(',')[1]
    ?.replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

const hash = (s: string) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7)

export function createFakeBrowser(d: {
  emit(type: string, fields: Record<string, unknown>): void
  macOnline(): boolean
}): FakeBrowser {
  const sent: Array<Record<string, unknown>> = []
  const inputs: Array<{ n: number; ev: BrowserEv }> = []
  let open: string | null = null
  let lastN = 0
  let seq = 0
  let nextTab = 1
  let tabs: Tab[] = []
  let active = ''
  let failNext: string | null = null
  let refuse: { why: BrowserClosedWhy; reason?: string } | null = null
  let hold = false
  let installable: number | null = null
  let installing: string | null = null
  const begin = (viewId: string) => {
    open = viewId
    lastN = 0
    seq = 0
    tabs = []
    active = newTab(FAKE_HOME).id
    sendTabs()
    sendFrame()
    sendFrame()
  }

  const urlOf = (t: Tab) => t.history[t.at] as string
  const current = () => tabs.find((t) => t.id === active) as Tab
  const newTab = (url: string): Tab => {
    const t: Tab = { id: `tab_${nextTab++}`, history: [url], at: 0, title: titleOf(url) }
    tabs.push(t)
    return t
  }
  const tabList = (): BrowserTab[] =>
    tabs.map((t) => ({ tab_id: t.id, url: urlOf(t), title: t.title, active: t.id === active }))
  const sendTabs = () => d.emit('browser.tabs', { view_id: open, tabs: tabList() })
  const sendFrame = () => {
    if (hold || !open) return
    const t = current()
    const url = urlOf(t)
    const sample = url === 'https://example.com/plans' && plansPage()
    const base = 40 + (hash(url) % 120)
    const bars = (seq % 5) + 1
    const jpeg = makeJpeg(FAKE_FRAME.w, FAKE_FRAME.h, (bx, by) => (by < bars ? 230 : (base + bx * 3) % 200))
    if (jpeg.length > BROWSER_JPEG_MAX_BYTES) throw new Error('fake frame too big')
    d.emit('browser.frame', {
      view_id: open,
      seq: ++seq,
      tab_id: t.id,
      w: sample ? 640 : FAKE_FRAME.w,
      h: sample ? 384 : FAKE_FRAME.h,
      jpeg: sample || b64urlEncode(jpeg),
      url,
      title: t.title,
    })
  }
  const apply = (ev: BrowserEv) => {
    const t = current()
    switch (ev.type) {
      case 'point': {
        const part =
          urlOf(t) === 'https://example.com/plans' ? plans : { x: 0, y: 16, w: 160, h: 80, words: '', role: 'image' }
        const inside =
          ev.seq === seq && ev.x >= part.x && ev.x < part.x + part.w && ev.y >= part.y && ev.y < part.y + part.h
        d.emit('browser.tabs', {
          view_id: open,
          tabs: [],
          point: { request: ev.request, ...(inside ? { part: ev.take ? part : { ...part, words: '' } } : {}) },
        })
        return
      }
      case 'nav':
        t.history = [...t.history.slice(0, t.at + 1), ev.url]
        t.at = t.history.length - 1
        t.title = titleOf(ev.url)
        break
      case 'back':
        t.at = Math.max(0, t.at - 1)
        t.title = titleOf(urlOf(t))
        break
      case 'forward':
        t.at = Math.min(t.history.length - 1, t.at + 1)
        t.title = titleOf(urlOf(t))
        break
      case 'reload':
        break
      case 'tab':
        if (ev.op === 'new') active = newTab('about:blank').id
        else if (ev.op === 'select' && tabs.some((x) => x.id === ev.tab_id)) active = ev.tab_id as string
        else if (ev.op === 'close' && tabs.length > 1) {
          const gone = ev.tab_id ?? active
          tabs = tabs.filter((x) => x.id !== gone)
          if (active === gone) active = (tabs[tabs.length - 1] as Tab).id
        }
        sendTabs()
        break
      default:
        return // a click, a key: nothing on a made-up page changes
    }
    sendFrame()
  }

  return {
    sent,
    inputs,
    get tabs() {
      return tabList()
    },
    get holdFrames() {
      return hold
    },
    set holdFrames(v: boolean) {
      hold = v
    },
    lag() {
      d.emit('browser.closed', { view_id: open, why: 'lag' })
    },
    end(why, reason) {
      d.emit('browser.closed', { view_id: open, why, ...(reason ? { reason } : {}) })
    },
    failNextInput(code = 'bad_frame') {
      failNext = code
    },
    refuseNext(why, reason) {
      refuse = { why, ...(reason ? { reason } : {}) }
    },
    needInstall(mb) {
      installable = mb
    },
    installProgress(pct) {
      if (installing) d.emit('browser.install', { view_id: installing, pct })
    },
    finishInstall() {
      const id = installing
      installing = null
      installable = null
      if (id) begin(id)
    },
    failInstall(reason) {
      const id = installing
      installing = null
      if (id) {
        d.emit('browser.install', { view_id: id, pct: 0, installable_mb: installable })
        d.emit('browser.closed', { view_id: id, why: 'refused', reason })
      }
    },
    async open({ viewId, maxW, maxH, install }) {
      if (!d.macOnline()) throw new TalosClientError('mac_offline', 'your Mac is offline')
      sent.push({
        type: 'browser.open',
        view_id: viewId,
        max_w: maxW,
        max_h: maxH,
        ...(install ? { install: true } : {}),
      })
      await Promise.resolve()
      if (installable !== null) {
        if (!install) {
          // the offer rides ahead of the close, as the Mac sends it (an older page drops it; the close keeps its old shape)
          d.emit('browser.install', { view_id: viewId, pct: 0, installable_mb: installable })
          d.emit('browser.closed', {
            view_id: viewId,
            why: 'refused',
            reason: "The browser isn't installed on this Mac yet.",
          })
          return
        }
        installing = viewId
        d.emit('browser.install', { view_id: viewId, pct: 0 })
        return
      }
      if (refuse) {
        const said = refuse
        refuse = null
        d.emit('browser.closed', { view_id: viewId, ...said })
        return
      }
      begin(viewId)
    },
    async close(viewId) {
      sent.push({ type: 'browser.close', view_id: viewId })
      if (viewId === open) open = null
      if (viewId === installing) installing = null
      await Promise.resolve()
    },
    ack(viewId, upto) {
      sent.push({ type: 'browser.ack', view_id: viewId, upto })
    },
    async input(viewId, n, ev, hooks) {
      if (!d.macOnline()) throw new TalosClientError('mac_offline', 'your Mac is offline')
      if (hooks.cancelled?.()) return
      sent.push({ type: 'browser.input', view_id: viewId, n, ev })
      if (failNext) {
        // as on the real socket: the frame has left, and the error naming it comes back later
        const code = failNext
        failNext = null
        setTimeout(() => hooks.refused(code, n), 0)
        return
      }
      await Promise.resolve()
      if (viewId !== open || n <= lastN) return
      if (n !== lastN + 1) {
        // the Mac ends a view that skipped a number
        open = null
        d.emit('browser.closed', { view_id: viewId, why: 'refused' })
        return
      }
      lastN = n
      inputs.push({ n, ev })
      apply(ev)
    },
  }
}
