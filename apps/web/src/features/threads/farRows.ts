// A reader who went far back has thousands of rows in the page. The browser skips drawing the old ones out of view (app.css,
// `data-far`); they stay in the page, so find, a jump and a selection reach them as ever.
import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'

/** The newest rows are left alone: a thread opens with no more than these. */
const NEWEST = 200
/** One view above and below is drawn as ever. */
const NEAR = '100% 0px'
/** After the last change of width, which gives every row another height. */
const RESIZED_MS = 300

/** A screen reader is not told what is in a skipped row, so the row itself says its words until it is near. */
function sayWords(row: HTMLElement, skipped: boolean): void {
  if (!skipped) {
    row.removeAttribute('role')
    row.removeAttribute('aria-label')
    return
  }
  const words = [row.querySelector('article')?.ariaLabel ?? '']
  const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  while (texts.nextNode()) words.push(texts.currentNode.nodeValue ?? '')
  row.setAttribute('role', 'article')
  row.setAttribute('aria-label', words.join(' ').replace(/\s+/g, ' ').trim())
}

/**
 * `seen`: an old row, drawn like any other. `skip`: it is far from the view, so the browser may leave it out. It is watched only once it
 * is on the page, and the browser keeps the height it had then, so nothing jumps when it comes into view again.
 */
export function useFarRows(content: RefObject<HTMLElement | null>, count: number): void {
  const watch = useRef<() => void>(undefined)
  // before the timeline's own size observer, which puts a reader's line back after all rows have their new height
  useLayoutEffect(() => {
    const body = content.current
    if (!body || typeof IntersectionObserver === 'undefined' || typeof ResizeObserver === 'undefined') return
    const turn = (row: HTMLElement, far: 'seen' | 'skip') => {
      if (row.dataset.far === far) return
      row.dataset.far = far
      sayWords(row, far === 'skip')
    }
    const near = new IntersectionObserver(
      (rows) => {
        for (const { target, isIntersecting } of rows) turn(target as HTMLElement, isIntersecting ? 'seen' : 'skip')
      },
      { root: body.parentElement, rootMargin: NEAR },
    )
    watch.current = () => {
      for (const row of [...body.querySelectorAll<HTMLElement>(':scope > [data-find-row]')].slice(0, -NEWEST)) {
        row.dataset.far ??= 'seen'
        near.observe(row)
      }
    }
    let width = body.clientWidth
    let timer: ReturnType<typeof setTimeout> | undefined
    /** Every row has another height now: draw them all once, so none keeps its old one. */
    const measureAgain = () => {
      near.disconnect()
      for (const row of body.querySelectorAll<HTMLElement>(':scope > [data-far]')) turn(row, 'seen')
      clearTimeout(timer)
      timer = setTimeout(() => watch.current?.(), RESIZED_MS)
    }
    const sizes = new ResizeObserver(() => {
      if (body.clientWidth === width) return
      width = body.clientWidth
      measureAgain()
    })
    // Text size, code size and code font (lib/theme.ts) change the heights and leave the width as it is.
    const root = document.documentElement
    let was = typeLook()
    const looks = new MutationObserver(() => {
      if (typeLook() === was) return
      was = typeLook()
      measureAgain()
    })
    looks.observe(root, { attributeFilter: ['style'] })
    sizes.observe(body)
    return () => {
      near.disconnect()
      sizes.disconnect()
      looks.disconnect()
      clearTimeout(timer)
    }
  }, [content])
  // biome-ignore lint/correctness/useExhaustiveDependencies: every new row moves the line between new and old
  useEffect(() => watch.current?.(), [count])
}

/** What to measure for the place of `el`: its row when that may be skipped, since asking for anything inside draws it. */
export const placeBox = (el: Element): Element => el.closest('[data-far]') ?? el

/** Text size, code size and code font as they are now (lib/theme.ts). */
export const typeLook = (): string =>
  ['font-size', '--code-size', '--code-font']
    .map((name) => document.documentElement.style.getPropertyValue(name))
    .join('|')
