// Text that is still being written is drawn again several times a second. Throwing all of it away each time leaves the thread without
// that text for an instant, and when the browser lays the page out just then, it cuts a reader's view off at the end of what is left
// and does not bring it back. So only what differs is changed, and a new piece goes in before the old one comes out.

const sameTag = (a: Node, b: Node): boolean =>
  a instanceof Element && b instanceof Element && a.cloneNode(false).isEqualNode(b.cloneNode(false))

/** Makes the children of `to` those of `from` (which gives its nodes away). What is the same already stays the same node. */
function patch(to: Node, from: Node): void {
  let old = to.firstChild
  let next = from.firstChild
  while (old && next) {
    const [oldAfter, nextAfter]: (ChildNode | null)[] = [old.nextSibling, next.nextSibling]
    if (!old.isEqualNode(next)) {
      if (sameTag(old, next)) patch(old, next)
      else if (old instanceof Text && next instanceof Text) old.data = next.data
      else {
        to.insertBefore(next, old)
        old.remove()
      }
    }
    old = oldAfter
    next = nextAfter
  }
  while (next) {
    const after: ChildNode | null = next.nextSibling
    to.appendChild(next)
    next = after
  }
  while (old) {
    const after: ChildNode | null = old.nextSibling
    old.remove()
    old = after
  }
}

/** Shows `html` in `box`. The caller has sanitized it (renderMarkdown). */
export function patchMarkup(box: Element, html: string): void {
  const made = document.createElement('template')
  made.innerHTML = html
  patch(box, made.content)
}
