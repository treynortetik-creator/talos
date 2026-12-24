// Tells the Mac app where the page's open modal sheet is (`modal_view`), so its desktop companion keeps off the sheet's buttons.
// With no sheet open, the rectangle is the message composer's box instead (its Send button sits at the bottom right, where the
// companion stands by default; issue 1416). The page sends geometry only, when it changes, and `null` once neither is on screen. Nothing is sent to a Mac app that does
// not list `modal-view` in its user agent, and nothing from a browser.
// `controls_view` says where every other button, switch, link and field on screen is, so he covers none of them (issue 1581), and
// where the words of a conversation are.
import {
  CONTROLS_VIEW_MAX,
  SHELL_FEATURE_CONTROLS_VIEW,
  SHELL_FEATURE_MODAL_COMPOSER,
  SHELL_FEATURE_MODAL_VIEW,
  TERMINAL_RECT_MAX,
} from '@talos-app/protocol'
import { onShellReady } from '../../features/native/shellReady.ts'
import { getShell, shellFeatures } from './shell.ts'

/** An open sheet or dialog: a Radix one says `data-state`; our own overlays say `aria-modal` or only a role. Menus and popovers are not modal sheets. */
const MODALS = [
  '[role="dialog"][data-state="open"]',
  '[role="alertdialog"][data-state="open"]',
  '[role="dialog"]:not([data-state]):not([hidden]):not([aria-hidden="true"])',
  '[role="alertdialog"]:not([data-state]):not([hidden]):not([aria-hidden="true"])',
  '[aria-modal="true"]:not([data-state="closed"]):not([hidden]):not([aria-hidden="true"])',
].join(', ')

const clamp = (n: number) => Math.min(TERMINAL_RECT_MAX, Math.max(0, Math.round(n)))

/** Open sheets and dialogs. A Radix Popover is also `role="dialog"` with `data-state="open"`, but it sits in a popper wrapper and is not modal. */
function openModals(): Element[] {
  return [...document.querySelectorAll(MODALS)].filter((el) => !el.closest('[data-radix-popper-content-wrapper]'))
}

/** The composer's box on a thread screen (its Send and Stop buttons are inside it). Not a modal: used only while no sheet is open. */
function composers(): Element[] {
  return [...document.querySelectorAll('[data-testid="composer"] .composer-card')]
}

/** The box around the given modals, in page pixels, or null when there are none (or none has a size yet). */
function modalRect(els: Element[]): { x: number; y: number; width: number; height: number } | null {
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const el of els) {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) continue
    left = Math.min(left, r.left)
    top = Math.min(top, r.top)
    right = Math.max(right, r.right)
    bottom = Math.max(bottom, r.bottom)
  }
  if (right <= left || bottom <= top) return null
  return { x: clamp(left), y: clamp(top), width: clamp(right - left), height: clamp(bottom - top) }
}

/** What can be clicked or typed in. A label too: it works its switch, and names it. */
const CONTROLS = [
  'a[href], button, input, select, textarea, summary, label, [contenteditable="true"]',
  ...['button', 'link', 'switch', 'checkbox', 'radio', 'tab', 'option', 'combobox', 'slider', 'textbox'].map(
    (r) => `[role="${r}"]`,
  ),
  '[role^="menuitem"]',
].join(', ')

/** The wk and ctx numbers at the top right. Worth reading even while a sheet stops the page behind it. */
const USAGE_TEXT = '[data-testid="session-trigger"]'

/** A conversation: its messages and notices are there to be read, so he keeps off their words too. */
const MESSAGES = '[data-testid="timeline"]'
const TEXT_BLOCK = 'p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, div, article'

type Box = { left: number; top: number; right: number; bottom: number }
const cut = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
})
const holds = (a: Box, b: Box) => a.left <= b.left && a.top <= b.top && a.right >= b.right && a.bottom >= b.bottom

/**
 * The controls on screen, in page pixels, each cut to what its scrolling lists show of it. With a sheet open: the sheet's and its
 * menus', whatever else still takes a click (a notice over it, the page beside a panel that does not stop it), and the usage text.
 */
function controlRects(): Array<{ x: number; y: number; width: number; height: number }> {
  const page: Box = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
  const shown = new Map<Element, Box>() // what an element lets its children show; many controls share a list
  const shownIn = (el: Element | null): Box => {
    if (!el) return page
    let box = shown.get(el)
    if (!box) {
      const s = getComputedStyle(el)
      box = s.position === 'fixed' ? page : shownIn(el.parentElement)
      // the page's own scroller is the window
      const clips = el !== document.body && el !== document.documentElement
      if (clips && /auto|scroll|hidden|clip/.test(`${s.overflow} ${s.overflowX} ${s.overflowY}`))
        box = cut(box, el.getBoundingClientRect())
      shown.set(el, box)
    }
    return box
  }
  const sheets = openModals()
  const sheetBoxes = sheets.map((m) => m.getBoundingClientRect())
  // A Radix sheet stops the page by its style, so what still takes a click says so itself. Our own panels only lie over it.
  const pageStopped = getComputedStyle(document.body).pointerEvents === 'none'
  const reachable = (el: Element, style: CSSStyleDeclaration, r: Box): boolean => {
    if (sheets.length === 0 || sheets.some((m) => m.contains(el)) || el.closest('[data-radix-popper-content-wrapper]'))
      return true
    if (pageStopped && style.pointerEvents !== 'none') return true
    return (!pageStopped || el.matches(USAGE_TEXT)) && !sheetBoxes.some((s) => holds(s, r))
  }
  const out: Array<{ x: number; y: number; width: number; height: number }> = []
  const add = (el: Element, r: Box, within: Element | null) => {
    if (r.right <= r.left || r.bottom <= r.top) return
    const style = getComputedStyle(el)
    if (style.visibility === 'hidden' || !reachable(el, style, r)) return
    const b = cut(r, style.position === 'fixed' ? page : shownIn(within))
    const x = clamp(b.left)
    const y = clamp(b.top)
    const width = clamp(b.right) - x
    const height = clamp(b.bottom) - y
    if (width > 0 && height > 0 && out.length < CONTROLS_VIEW_MAX) out.push({ x, y, width, height })
  }
  for (const el of document.querySelectorAll(CONTROLS)) add(el, el.getBoundingClientRect(), el.parentElement)
  // After the controls, so a long conversation never pushes a button out of the list.
  const range = document.createRange()
  for (const el of textBlocks()) {
    range.selectNodeContents(el) // the words, not the empty room beside a short line
    add(el, range.getBoundingClientRect(), el)
  }
  return out
}

/** The paragraphs, list items and notice lines of the conversation that are on screen. Words inside a control are left out: it counts already. */
function textBlocks(): Set<Element> {
  const blocks = new Set<Element>()
  for (const list of document.querySelectorAll(MESSAGES)) {
    const walk = document.createTreeWalker(list, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (n) => {
      if (!(n instanceof Element)) return n.nodeValue?.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
      if (n.matches(CONTROLS) || n.matches('.sr-only')) return NodeFilter.FILTER_REJECT
      const r = n.getBoundingClientRect()
      const away = r.height > 0 && (r.bottom <= 0 || r.top >= window.innerHeight)
      return away ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP
    })
    while (walk.nextNode()) {
      const block = walk.currentNode.parentElement?.closest(TEXT_BLOCK)
      if (block) blocks.add(block)
    }
  }
  return blocks
}

/** How long the page must be still before the controls are measured, and the longest that waits on a page that never is (a reply being written). */
const CONTROLS_STILL_MS = 250
const CONTROLS_WAIT_MS = 1000

/** Tells the Mac app where the controls are, when that changes. */
function watchControls(): () => void {
  if (!shellFeatures().includes(SHELL_FEATURE_CONTROLS_VIEW)) return () => {}
  let sent = '[]' // a new document starts with none as far as the Mac app knows
  let timer: ReturnType<typeof setTimeout> | undefined
  let asked: number | null = null
  const send = () => {
    clearTimeout(timer)
    asked = null
    const rects = controlRects()
    const key = JSON.stringify(rects)
    if (key === sent) return
    sent = key
    getShell()?.bridge.send({ type: 'controls_view', rects })
  }
  const soon = () => {
    const now = Date.now()
    asked ??= now
    clearTimeout(timer)
    timer = setTimeout(send, Math.max(0, Math.min(CONTROLS_STILL_MS, asked + CONTROLS_WAIT_MS - now)))
  }
  const mo = new MutationObserver(soon)
  mo.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true })
  const moves = ['scroll', 'transitionend', 'animationend', 'load'] // `load`: a picture that arrived pushes what is under it
  for (const e of moves) document.addEventListener(e, soon, { capture: true, passive: true })
  window.addEventListener('resize', soon)
  const offReady = onShellReady(() => {
    sent = '[]'
    send()
  })
  soon()
  return () => {
    clearTimeout(timer)
    mo.disconnect()
    for (const e of moves) document.removeEventListener(e, soon, { capture: true })
    window.removeEventListener('resize', soon)
    offReady()
  }
}

/** Starts watching; returns the stop. Does nothing outside the Mac app, or in an app without the feature. */
export function watchModalView(): () => void {
  if (getShell()?.kind !== 'desktop' || !shellFeatures().includes(SHELL_FEATURE_MODAL_VIEW)) return () => {}
  let sent = JSON.stringify([null, false]) // a new document starts with no sheet as far as the Mac app knows
  let frame = 0
  // a sheet that resizes without the DOM changing (a style, a class, a dragged textarea) asks again
  const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => soon())
  let watched: Element[] = []
  const watchSizes = (els: Element[]) => {
    if (!ro) return
    for (const el of watched) if (!els.includes(el)) ro.unobserve(el)
    for (const el of els) if (!watched.includes(el)) ro.observe(el)
    watched = els
  }
  const send = (force = false) => {
    const sheets = openModals()
    const boxes = shellFeatures().includes(SHELL_FEATURE_MODAL_COMPOSER) ? composers() : []
    const sheet = modalRect(sheets)
    const rect = sheet ?? modalRect(boxes)
    const composer = sheet === null && rect !== null
    watchSizes([...sheets, ...boxes])
    const key = JSON.stringify([rect, composer])
    if (!force && key === sent) return
    sent = key
    getShell()?.bridge.send(composer ? { type: 'modal_view', rect, composer: true } : { type: 'modal_view', rect })
  }
  const soon = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => send())
  }
  const mo = new MutationObserver(soon)
  mo.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-state', 'aria-modal', 'aria-hidden', 'hidden', 'role'],
  })
  window.addEventListener('resize', soon)
  const stopControls = watchControls()
  const offReady = onShellReady(() => {
    sent = JSON.stringify([null, false])
    send()
  })
  return () => {
    stopControls()
    cancelAnimationFrame(frame)
    mo.disconnect()
    ro?.disconnect()
    window.removeEventListener('resize', soon)
    offReady()
  }
}
