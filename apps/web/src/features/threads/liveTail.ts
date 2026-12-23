/**
 * The text so far without a Markdown mark that is only half there, so the owner never sees `**Aftern` or an empty bullet for a
 * moment. Only the last line is touched, and nothing inside an open code fence. The finished message is always the agent's own text.
 */
export function tidyTail(text: string): string {
  if ((text.match(/^ {0,3}(?:```|~~~)/gm)?.length ?? 0) % 2 === 1) return text
  const at = text.lastIndexOf('\n') + 1
  const head = text.slice(0, at)
  let line = text.slice(at)
  // a list, heading or fence mark with nothing after it yet
  if (/^\s*(?:[-*+]|\d{1,9}[.)]|#{1,6}|`{1,2}|\*{1,3}|_{1,3})?\s*$/.test(line)) return head.trimEnd()
  line = line.replace(/\[([^\]\n]*)\]\([^)\n]*$/, '$1') // a link whose address is still coming: its words alone
  line = line.replace(/(^|[\s(])(?:\*{1,3}|`)$/, '$1') // a mark that has just opened
  if ((line.match(/`/g)?.length ?? 0) % 2 === 1) return `${head}${line}\``
  const marks = line.replace(/`[^`]*`/g, '').match(/\*\*/g)?.length ?? 0
  if (marks % 2 === 0) return head + line
  return `${head}${line.replace(/\*$/, '').trimEnd()}**` // the closing mark, whole or with one star already there
}
