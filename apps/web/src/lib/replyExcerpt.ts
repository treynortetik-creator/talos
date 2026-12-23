import { oneLine } from './markdownWords.ts'

/**
 * The short quote a reply bar shows: a markdown message without its marks, whitespace collapsed, cut to 80 units with an
 * ellipsis, never inside a surrogate pair.
 */
export function replyExcerpt(t: string, format?: 'markdown' | 'plain'): string {
  const one = oneLine(t, format)
  if (one.length <= 80) return one
  let end = 79
  const last = one.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${one.slice(0, end)}…`
}
