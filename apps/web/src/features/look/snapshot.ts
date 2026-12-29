// A picture of the view being left, taken before the page changes. Small and in the main bundle: it must be taken inside the
// render that changes the page, which is the last moment the old view is still there.

/** A copy of the outgoing view with every scroll place noted, taken before the page changes. */
export interface Snapshot {
  node: HTMLElement
  scrolls: Array<{ index: number; top: number; left: number }>
}

/** Attributes the copy loses: what identifies an element, and every name or description a query or assistive tech reads. */
export const UNNAMED = [
  'id',
  'data-testid',
  'autofocus',
  'aria-label',
  'aria-labelledby',
  'aria-describedby',
  'aria-description',
  'placeholder',
  'title',
  'alt',
  'name',
  'for',
] as const

/** What can be emptied in the copy: a message or card, and what the browser skips of a long thread (threads/farRows.ts). */
const ROWS = '[data-far="skip"], [data-msg-id], [id^="card-"]'

/** Empties the copy of every row that is wholly out of view, at the height it has. Returns the elements of `root` the copy still has. */
function emptyUnseen(root: HTMLElement, node: HTMLElement): HTMLElement[] {
  const viewH = root.ownerDocument.defaultView?.innerHeight ?? 0
  const copies = node.querySelectorAll<HTMLElement>(ROWS)
  const unseen = new Map<Element, { copy: HTMLElement; height: number }>()
  // all are measured before the first is emptied, and nothing inside a skipped row is asked for: that would draw it
  let last: Element | undefined
  root.querySelectorAll(ROWS).forEach((row, i) => {
    if (last?.contains(row)) return
    const { top, bottom, height } = row.getBoundingClientRect()
    if (!height || (bottom > 0 && top < viewH)) return
    last = row
    unseen.set(row, { copy: copies[i] as HTMLElement, height })
  })
  for (const { copy, height } of unseen.values()) {
    copy.replaceChildren()
    copy.style.boxSizing = 'border-box'
    copy.style.height = `${height}px`
  }
  let inside: Element | undefined
  return [...root.querySelectorAll<HTMLElement>('*')].filter((el) => {
    if (inside?.contains(el)) return false
    if (unseen.has(el)) inside = el
    return true
  })
}

/**
 * A picture of `root` as it is now: a deep copy, made harmless (no ids or names, no frames, nothing that plays), inert and not for
 * assistive tech. A message out of view keeps its height and none of its content.
 */
export function captureSnapshot(root: HTMLElement): Snapshot {
  const node = root.cloneNode(true) as HTMLElement
  const scrolls: Snapshot['scrolls'] = []
  const orig = emptyUnseen(root, node)
  for (let i = 0; i < orig.length; i++) {
    const el = orig[i] as HTMLElement
    if (el.scrollTop || el.scrollLeft) scrolls.push({ index: i, top: el.scrollTop, left: el.scrollLeft })
  }
  // An empty box's placeholder is what it shows: the copy keeps that text as its value, in the placeholder's own colour, so
  // the picture looks the same once the attribute goes (a value is no name: no label, placeholder or text query finds it).
  const copies = node.querySelectorAll<HTMLElement>('*')
  for (let i = 0; i < orig.length; i++) {
    const real = orig[i] as HTMLInputElement | HTMLTextAreaElement
    const hint = real.getAttribute?.('placeholder')
    if (!hint || !('value' in real) || real.value !== '') continue
    const copy = copies[i] as HTMLInputElement | HTMLTextAreaElement
    copy.value = hint
    const win = root.ownerDocument.defaultView
    const colour = win?.getComputedStyle(real, '::placeholder').color
    copy.style.color = colour || 'var(--text-2)'
    copy.style.setProperty('-webkit-text-fill-color', colour || 'var(--text-2)')
  }
  // the copy answers to nothing of the real view's: no ids, test ids or autofocus, and no name a label, placeholder or title
  // query, or assistive tech, could find it by (a second "Message" box while a switch plays would be found beside the real one),
  // no frames, nothing that loads or plays. Its TEXT stays (it is the picture): a text query (getByText) still sees it for the
  // 1.6 s of a switch; assistive tech and role queries do not (aria-hidden, inert).
  for (const el of [node, ...node.querySelectorAll(`[${UNNAMED.join('],[')}]`)])
    for (const name of UNNAMED) el.removeAttribute(name)
  // a <label> names the control inside it by its text: the copy's are plain spans (inline, as a label is)
  for (const label of node.querySelectorAll('label')) {
    const span = label.ownerDocument.createElement('span')
    for (const a of label.attributes) span.setAttribute(a.name, a.value)
    span.append(...label.childNodes)
    label.replaceWith(span)
  }
  // Frames and media are made inert in place, element for element, so the scroll places (taken by index above) still land on
  // the same elements: a frame becomes a div holding the same children, a <source> keeps its place without its address.
  for (const el of node.querySelectorAll('iframe, embed, object')) {
    const div = el.ownerDocument.createElement('div')
    div.append(...el.childNodes)
    el.replaceWith(div)
  }
  for (const el of node.querySelectorAll('audio, video')) {
    el.removeAttribute('autoplay')
    el.removeAttribute('src')
    for (const source of el.querySelectorAll('source')) {
      source.removeAttribute('src') // a <source> with an address would start a load too
      source.removeAttribute('srcset')
    }
  }
  node.setAttribute('aria-hidden', 'true')
  node.setAttribute('inert', '')
  return { node, scrolls }
}
