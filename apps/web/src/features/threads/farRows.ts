// A reader who went far back has thousands of rows in the page. The browser skips drawing the old ones out of view (app.css,
// `data-far`); they stay in the page, so find, a jump and a selection reach them as ever.
import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'

/** The newest rows are left alone: a thread opens with no more than these. */
export const NEWEST = 200
/** One view above and below is drawn as ever. */
const NEAR = '100% 0px'
/** After the last change of width, which gives every row another height. */
const RESIZED_MS = 300

/** What a screen reader says for a row that it can't look into. */
function wordsOf(row: Element): string {
  const words = [row.querySelector('article')?.ariaLabel ?? '']
  const texts = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  while (texts.nextNode()) words.push(texts.currentNode.nodeValue ?? '')
  return words.join(' ').replace(/\s+/g, ' ').trim()
}

function say(el: Element, words: string): void {
  el.setAttribute('role', 'article')
  el.setAttribute('aria-label', words)
}

/**
 * A screen reader is not told what is in a skipped row, so the row itself says its words until it is near. A box of rows says them
 * message by message, in the empty lines next to it (rowBoxes.tsx).
 */
function sayWords(row: HTMLElement, skipped: boolean): void {
  const lines = row.dataset.box === undefined ? null : row.nextElementSibling
  if (lines instanceof HTMLElement) {
    lines.hidden = !skipped
    row.ariaHidden = skipped ? 'true' : null
    if (!skipped) return
    const rows = [...row.children]
    while (lines.childElementCount > rows.length) lines.lastElementChild?.remove()
    while (lines.childElementCount < rows.length) lines.append(document.createElement('div'))
    rows.forEach((one, i) => {
      say(lines.children[i] as Element, wordsOf(one))
    })
  } else if (skipped) say(row, wordsOf(row))
  else {
    row.removeAttribute('role')
    row.removeAttribute('aria-label')
  }
}

/** The rows that stand in a box (rowBoxes.tsx), with the lines between them; or the row itself. */
export const rowsIn = (row: Element): HTMLElement[] =>
  [...(row.querySelector(':scope > [data-box]')?.children ?? [row])] as HTMLElement[]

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
    const linesOf = new WeakMap<Element, number>()
    watch.current = () => {
      const old = [...body.querySelectorAll<HTMLElement>(':scope > [data-find-row]')].slice(0, -NEWEST)
      for (const row of [...body.querySelectorAll<HTMLElement>(':scope > * > [data-box]'), ...old]) {
        // a box with another number of lines, as when older messages take the line of the day away, is measured again
        const lines = row.childElementCount
        if (row.dataset.far === undefined || linesOf.get(row) !== lines) {
          turn(row, 'seen')
          near.unobserve(row)
          linesOf.set(row, lines)
        }
        near.observe(row)
      }
    }
    let width = body.clientWidth
    let timer: ReturnType<typeof setTimeout> | undefined
    /** Every row has another height now: draw them all once, so none keeps its old one. */
    const measureAgain = () => {
      near.disconnect()
      for (const row of body.querySelectorAll<HTMLElement>('[data-far]')) turn(row, 'seen')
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

/** What to measure for the place of `el`: its row, or box of rows, when that is skipped, since asking for anything inside draws it. */
export const placeBox = (el: Element): Element => el.closest('[data-far="skip"]') ?? el

/** Text size, code size and code font as they are now (lib/theme.ts). */
export const typeLook = (): string =>
  ['font-size', '--code-size', '--code-font']
    .map((name) => document.documentElement.style.getPropertyValue(name))
    .join('|')
