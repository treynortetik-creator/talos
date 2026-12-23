// Do scroll bars take up room here? On a Mac they do with a mouse plugged in, or with "Show scroll bars: Always"; with a trackpad they float
// over the page. CSS cannot ask, so a hidden scroll box is measured, and <html data-classic-scrollbars> says so to theme/app.css.
// The box is exempt from the app's own scroll bar rules (data-scrollbar-probe), or it would only ever measure those.

/** Pointer moves measure at most this often: each measurement lays the box out. */
const MOVE_GAP_MS = 2000

const AXES = ['overflow-x', 'overflow-y']

/** WebKit keeps the bar a scroll area already has, white track and all, when only the bar's style changes. Each area stops scrolling for
 *  one layout, which nobody sees, and builds its bars again. */
function rebuildScrollbars(doc: Document, probe: HTMLElement) {
  const areas: { el: HTMLElement; was: { value: string; priority: string }[]; top: number; left: number }[] = []
  for (const el of doc.querySelectorAll<HTMLElement>('body *')) {
    if (el === probe) continue
    const { overflowX, overflowY } = getComputedStyle(el)
    if (!/auto|scroll/.test(`${overflowX} ${overflowY}`)) continue
    const was = AXES.map((p) => ({ value: el.style.getPropertyValue(p), priority: el.style.getPropertyPriority(p) }))
    areas.push({ el, was, top: el.scrollTop, left: el.scrollLeft })
  }
  for (const { el } of areas) for (const p of AXES) el.style.setProperty(p, 'hidden', 'important')
  void doc.body.offsetWidth
  for (const { el, was } of areas)
    AXES.forEach((p, i) => {
      el.style.setProperty(p, was[i]?.value ?? '', was[i]?.priority)
    })
  // without its bar the inside is wider and so shorter: an area near its end was moved up
  for (const { el, top, left } of areas) {
    if (el.scrollTop !== top) el.scrollTop = top
    if (el.scrollLeft !== left) el.scrollLeft = left
  }
}

/**
 * Starts watching, and returns the way to stop. Nothing announces that the bars changed kind, and a web view may keep the box's old size
 * until it is laid out again, so the box is laid out afresh when the window is focused or shown, and as the pointer moves: that is the
 * first thing a mouse just plugged in does, and it does not focus the window.
 */
export function watchClassicScrollbars(doc: Document = document): () => void {
  const box = doc.createElement('div')
  box.dataset.scrollbarProbe = ''
  box.setAttribute('aria-hidden', 'true')
  // set through the style object: the relay's page policy refuses a style attribute
  Object.assign(box.style, {
    position: 'fixed',
    top: '-200px',
    left: '0',
    width: '100px',
    height: '100px',
    overflow: 'scroll',
    visibility: 'hidden',
    pointerEvents: 'none',
  })
  const inside = doc.createElement('div')
  inside.style.height = '100%'
  box.append(inside)
  doc.body.append(box)

  const measure = () => {
    box.style.display = 'none'
    void box.offsetWidth // makes the web view drop the old layout; without a read in between, the two changes cancel out
    box.style.display = ''
    const classic = box.offsetWidth > box.clientWidth
    if (classic === doc.documentElement.hasAttribute('data-classic-scrollbars')) return
    doc.documentElement.toggleAttribute('data-classic-scrollbars', classic)
    rebuildScrollbars(doc, box)
  }
  let movedAt = Number.NEGATIVE_INFINITY
  let waiting: ReturnType<typeof setTimeout> | undefined
  const moved = () => {
    waiting = undefined
    movedAt = performance.now()
    measure()
  }
  const onMove = () => {
    if (waiting !== undefined) return
    const left = movedAt + MOVE_GAP_MS - performance.now()
    if (left <= 0) moved()
    else waiting = setTimeout(moved, left) // later, not never: one nudge may be all the mouse gives
  }
  measure()
  // a web view that does lay the box out again by itself is heard at once
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
  ro?.observe(inside)
  const win = doc.defaultView
  win?.addEventListener('focus', measure)
  doc.addEventListener('visibilitychange', measure)
  // capture: a part of the page that keeps its pointer events to itself must not hide them
  doc.addEventListener('pointermove', onMove, { capture: true, passive: true })
  return () => {
    clearTimeout(waiting)
    ro?.disconnect()
    win?.removeEventListener('focus', measure)
    doc.removeEventListener('visibilitychange', measure)
    doc.removeEventListener('pointermove', onMove, { capture: true })
    box.remove()
    doc.documentElement.removeAttribute('data-classic-scrollbars')
  }
}
