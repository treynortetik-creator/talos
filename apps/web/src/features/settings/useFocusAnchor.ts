// A setting opened from the search or the palette: wait for its page to load, scroll to it and mark it for a moment
// (app.css, data-setting-mark). The focus goes to the row, not the control: Enter may still be down from the pick, and must not
// flip a switch or sign the person out. One Tab reaches the control.
import { useEffect } from 'react'
import { SETTING_ANCHORS } from './settingsIndex.ts'

const MARK_MS = 2400

function mark(el: HTMLElement): () => void {
  const row = el.matches('input,select,textarea,button') ? (el.parentElement ?? el) : el
  // buttons share a row, so only the one that was asked for is marked
  const marked = el.matches('button:not([role=switch])') ? el : row
  if (!row.matches('a,[tabindex]')) row.tabIndex = -1
  row.setAttribute('data-setting-row', '')
  marked.setAttribute('data-setting-mark', '')
  row.focus({ preventScroll: true })
  const show = () => marked.scrollIntoView?.({ block: 'center' })
  show()
  // a list above it that loads late must not push it off the screen
  const page = el.closest('[data-testid=settings-body]')
  const grows = page && typeof ResizeObserver === 'function' ? new ResizeObserver(show) : null
  if (page) grows?.observe(page)
  const done = () => {
    grows?.disconnect()
    marked.removeAttribute('data-setting-mark')
  }
  const timer = window.setTimeout(done, MARK_MS)
  return () => {
    window.clearTimeout(timer)
    done()
  }
}

/** Drawn beside the section: it looks for the row once the section's code is there, however long that took.
 *  `visit` changes with every opening, so picking the same setting twice marks it twice. */
export function FocusAnchor({ hash, visit }: { hash: string; visit: string }) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs at every opening
  useEffect(() => {
    const id = decodeURIComponent(hash.slice(1))
    // Only the known anchors: other links (the Mac app's #devices) keep their own scrolling and focus.
    if (!SETTING_ANCHORS.has(id) && id !== 'shared-pages') return
    let tries = 0
    let stop = () => {}
    const find = () => {
      const el = document.getElementById(id)
      if (el) stop = mark(el)
      else if (document.querySelector('[data-testid=settings-body] .late') || ++tries < 40) {
        const timer = window.setTimeout(find, 50)
        stop = () => window.clearTimeout(timer)
      }
    }
    find()
    return () => stop()
  }, [hash, visit])
  return null
}
