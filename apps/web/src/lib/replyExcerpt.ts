/** The short quote a reply bar shows: whitespace collapsed, cut to 80 units with an ellipsis, never inside a surrogate pair. */
export function replyExcerpt(t: string): string {
  const one = t.replace(/\s+/g, ' ').trim()
  if (one.length <= 80) return one
  let end = 79
  const last = one.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${one.slice(0, end)}…`
}
