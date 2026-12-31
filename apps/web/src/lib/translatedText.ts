// Page translation can replace a text node while React still holds the original. It is already
// gone for removal, and no longer usable as an insertion point. Keep all other DOM checks intact.
export function guardTranslatedText() {
  const { removeChild, insertBefore } = Element.prototype
  const missing = (parent: Element, child: Node | null) =>
    child?.nodeType === Node.TEXT_NODE &&
    child.parentNode !== parent &&
    parent.isConnected &&
    (!child.isConnected || parent.contains(child))

  Element.prototype.removeChild = function <T extends Node>(this: Element, child: T): T {
    return missing(this, child) ? child : (removeChild.call(this, child) as T)
  }
  Element.prototype.insertBefore = function <T extends Node>(this: Element, child: T, before: Node | null): T {
    return insertBefore.call(this, child, missing(this, before) ? null : before) as T
  }
}
