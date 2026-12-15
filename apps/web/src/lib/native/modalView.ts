// Tells the Mac app where the page's open modal sheet is (`modal_view`), so its desktop companion keeps off the sheet's buttons.
// With no sheet open, the rectangle is the message composer's box instead (its Send button sits at the bottom right, where the
// companion stands by default; issue 1416). The page sends geometry only, when it changes, and `null` once neither is on screen. Nothing is sent to a Mac app that does
// not list `modal-view` in its user agent, and nothing from a browser.
import { SHELL_FEATURE_MODAL_COMPOSER, SHELL_FEATURE_MODAL_VIEW, TERMINAL_RECT_MAX } from '@talos-app/protocol'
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
  const offReady = onShellReady(() => {
    sent = JSON.stringify([null, false])
    send()
  })
  return () => {
    cancelAnimationFrame(frame)
    mo.disconnect()
    ro?.disconnect()
    window.removeEventListener('resize', soon)
    offReady()
  }
}
