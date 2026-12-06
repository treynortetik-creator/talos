// At most `n` UTF-16 units of a text, never ending inside a surrogate pair (the same units the hub counts in). A leaf: no imports.
export function cutUtf16(text: string, n: number): string {
  if (text.length <= n) return text
  const cut = text.slice(0, n)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}
