// Small hand-written markdown to readable plain text converter for spoken replies.
// Not a full CommonMark parser: it covers what agent replies use (emphasis, lists, code,
// links, images, headings, tables).

const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/

/** An opening or closing fence line: its character, its length and what follows it (CommonMark). */
export function fenceLine(line: string): { ch: string; len: number; rest: string } | null {
  const m = FENCE.exec(line)
  if (!m) return null
  const run = m[1] as string
  return { ch: run[0] as string, len: run.length, rest: m[2] as string }
}

/** Does `line` close a block opened by `open`? Same character, at least as long, nothing after it but spaces. */
export function closesFence(open: { ch: string; len: number }, line: string): boolean {
  const f = fenceLine(line)
  return f !== null && f.ch === open.ch && f.len >= open.len && f.rest.trim() === ''
}

function stripEmphasis(s: string): string {
  return s
    .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, '$1')
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .replace(/(?<![\w_])__(?=\S)(.+?)(?<=\S)__(?![\w_])/g, '$1')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1')
    .replace(/\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*/g, '$1')
    .replace(/(?<![\w_])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?![\w_])/g, '$1')
}

function inline(line: string): string {
  const stash: string[] = []
  const hold = (v: string): string => `\u0000${stash.push(v) - 1}\u0000`
  const fill = (v: string): string =>
    // biome-ignore lint/suspicious/noControlCharactersInRegex: placeholder delimiters
    v.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => stash[Number(i)] ?? '')
  let s = line.replace(/`+([^`\n]+?)`+/g, (_m, code: string) => hold(code))
  s = s.replace(/!\[([^\]\n]*)\]\(([^)\s]*)[^)]*\)/g, (_m, alt: string) => hold(`[image: ${fill(alt)}]`))
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)[^)]*\)/g, (_m, text: string, url: string) => {
    const t = fill(stripEmphasis(text))
    return hold(t === url ? url : `${t} (${url})`)
  })
  return fill(stripEmphasis(s))
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => inline(c.trim()))
}

/** The plain lines of `md` before blank runs are closed up, each with the number of the line it came from (0 = the first). */
export function plainLines(md: string): Array<{ text: string; line: number }> {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const out: Array<{ text: string; line: number }> = []
  let fence: { ch: string; len: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (fence) {
      if (closesFence(fence, line)) fence = null
      else out.push({ text: line, line: i })
      continue
    }
    const open = fenceLine(line)
    if (open) {
      fence = open
      continue
    }
    const next = lines[i + 1]
    if (line.includes('|') && next?.includes('|') && TABLE_SEP.test(next)) {
      out.push({ text: cells(line).join(' · '), line: i })
      i++ // skip the separator row
      while (i + 1 < lines.length && (lines[i + 1] as string).includes('|') && (lines[i + 1] as string).trim()) {
        i++
        out.push({ text: cells(lines[i] as string).join(' · '), line: i })
      }
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue // horizontal rule
    let l = line.replace(/^(\s*)#{1,6}\s+(.*?)(\s+#+)?\s*$/, '$1$2')
    l = l.replace(/^(\s*)(?:>\s?)+/, '$1')
    l = l.replace(/^(\s*)[-*+]\s+/, '$1- ')
    out.push({ text: inline(l), line: i })
  }
  return out
}

export function markdownToPlain(md: string): string {
  return plainLines(md)
    .map((l) => l.text)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
}
