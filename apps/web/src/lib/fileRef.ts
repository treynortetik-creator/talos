// A relative Markdown link in a reply ("[a](src/a.ts:12)") is a citation of a file in the thread's folder, with an optional line.
// This reads one: it returns the folder-relative path and line, or null when the href is anything else (a web link, an absolute
// path, an anchor, a name with no extension) or the path climbs out of the folder.
export type FileRef = { path: string; line?: number }

export function parseFileRef(href: string): FileRef | null {
  let h = href.trim()
  if (!h || /^[a-z][a-z0-9+.-]*:/i.test(h) || h.startsWith('/') || h.startsWith('#') || h.startsWith('\\')) return null
  let line: number | undefined
  const frag = /#L(\d+)(?:-L?\d+)?$/i.exec(h)
  if (frag) {
    line = Number(frag[1])
    h = h.slice(0, frag.index)
  } else {
    const colon = /:(\d+)(?::\d+)?$/.exec(h)
    if (colon) {
      line = Number(colon[1])
      h = h.slice(0, colon.index)
    }
  }
  if (h.includes('#') || h.includes('?') || h.includes('\\')) return null
  let decoded = h
  try {
    decoded = decodeURIComponent(h)
  } catch {
    return null
  }
  const parts: string[] = []
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.pop() === undefined) return null // out of the folder
      continue
    }
    parts.push(seg)
  }
  const last = parts[parts.length - 1]
  if (!last || !/\.[A-Za-z0-9]+$/.test(last)) return null
  return { path: parts.join('/'), ...(line !== undefined && line > 0 ? { line } : {}) }
}
