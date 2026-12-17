// Whether a JSON text holds the same key twice in one object, at any depth. JSON.parse keeps only the last one, so a card that reads the
// parsed value would show a different call than the text says. Call it only on text JSON.parse already accepted.

/** True when some object in the (well-formed) JSON text has a repeated key. */
export function hasDuplicateJsonKey(text: string): boolean {
  let i = 0
  const skip = () => {
    while (i < text.length && ' \t\n\r'.includes(text.charAt(i))) i++
  }
  const str = (): string => {
    const start = i
    i++
    while (text.charAt(i) !== '"') i += text.charAt(i) === '\\' ? 2 : 1
    i++
    return JSON.parse(text.slice(start, i)) as string
  }
  const value = (): boolean => {
    skip()
    const c = text.charAt(i)
    if (c === '{') {
      i++
      skip()
      if (text.charAt(i) === '}') {
        i++
        return false
      }
      const seen = new Set<string>()
      for (;;) {
        skip()
        const key = str()
        if (seen.has(key)) return true
        seen.add(key)
        skip()
        i++ // the colon
        if (value()) return true
        skip()
        if (text.charAt(i++) !== ',') return false
      }
    }
    if (c === '[') {
      i++
      skip()
      if (text.charAt(i) === ']') {
        i++
        return false
      }
      for (;;) {
        if (value()) return true
        skip()
        if (text.charAt(i++) !== ',') return false
      }
    }
    if (c === '"') {
      str()
      return false
    }
    while (i < text.length && !',]} \t\n\r'.includes(text.charAt(i))) i++
    return false
  }
  return value()
}
