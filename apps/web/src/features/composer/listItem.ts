import { replaceSelection } from './editText.ts'

// The same line starts count while writing and after sending. Leave fenced examples and quotes alone.
export const hasFence = (text: string) => /^[ \t]*(?:```|~~~)/m.test(text)

export function listItem(line: string) {
  const match = /^( *)(?:- (?:\[([ xX])\](?: |$))?|([1-9]\d{0,8})\. )/.exec(line)
  if (!match) return
  const [prefix, indent, check, digits] = match
  return { indent, check, number: digits ? Number(digits) : undefined, words: line.slice(prefix.length) }
}

export function editList(ta: HTMLTextAreaElement, action: 'continue' | 'indent' | 'outdent') {
  const { value, selectionStart: caret, selectionEnd } = ta
  if (caret !== selectionEnd) return false
  const start = value.slice(0, caret).lastIndexOf('\n') + 1
  const end = value.indexOf('\n', caret)
  const line = value.slice(start, end < 0 ? undefined : end)
  const item = listItem(line)
  // inside an open code block a dash is a dash; after a closed one lists go on as usual
  const inCode = (value.slice(0, start).match(/^[ \t]*(?:```|~~~)/gm)?.length ?? 0) % 2 === 1
  if (!item || inCode) return false
  const { indent, check, number, words } = item
  if (action === 'continue') {
    if (caret < start + line.length - words.length) return false
    if (words.trim()) {
      const marker = number ? `${number + 1}. ` : check ? '- [ ] ' : '- '
      replaceSelection(ta, `\n${indent}${marker}`)
    } else {
      ta.setSelectionRange(start, start + line.length)
      replaceSelection(ta, '')
    }
  } else {
    if (action === 'outdent' && !indent) return false
    // one level under the line above, then Tab leaves the message box: without an end the keyboard could never get out
    const above = listItem(value.slice(value.lastIndexOf('\n', start - 2) + 1, Math.max(0, start - 1)))
    if (action === 'indent' && indent.length >= (above?.indent.length ?? 0) + 2) return false
    const remove = action === 'outdent' ? Math.min(2, indent.length) : 0
    ta.setSelectionRange(start, start + remove)
    replaceSelection(ta, remove ? '' : '  ')
    const next = remove ? Math.max(start, caret - remove) : caret + 2
    ta.setSelectionRange(next, next)
  }
  return true
}
