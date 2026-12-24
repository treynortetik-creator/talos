/** The most of a selected passage that goes into the reply bar. */
const QUOTE_MAX = 200

export const quoteOf = (t: string) => {
  const one = t.replace(/\s+/g, ' ').trim()
  return one.length > QUOTE_MAX ? `${one.slice(0, QUOTE_MAX - 1)}…` : one
}

export const focusBox = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.focus()
