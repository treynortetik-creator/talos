// The .md viewer's data side: what counts as a Markdown attachment, the sibling-image map, the outline and the chunking for big files.
import type { AttachmentRefT } from '@talos-app/protocol'
import type { MdImages } from '../../lib/markdown.ts'
import { mediaUrl } from './media.ts'

/** A file bigger than this is cut into chunks and drawn as the reader scrolls (never all at once). */
export const LARGE_BYTES = 1024 * 1024
/** About this much source per chunk (a chunk ends at the first blank line outside a code fence after it). */
export const CHUNK_BYTES = 64 * 1024

type FileInfo = Pick<AttachmentRefT, 'name' | 'mime' | 'kind'>
export const isMarkdownAtt = (a: FileInfo): boolean =>
  a.kind === 'file' && (/^text\/(x-)?markdown\b/i.test(a.mime) || /\.(md|markdown)$/i.test(a.name))

const TEXT_EXT = /\.(txt|log|csv|tsv|json|ya?ml|toml|sh|py|ts|js|swift|diff|eml)$/i

const isHtmlFile = (a: FileInfo): boolean => /^text\/html\b/i.test(a.mime) || /\.html?$/i.test(a.name)

/** A common text file the chat shows as a card (TextFileCard.tsx): a listed extension or any text/* mime. Markdown keeps its own card, so it is checked first; an HTML file stays a file chip. */
export const isTextAtt = (a: FileInfo): boolean =>
  a.kind === 'file' && !isMarkdownAtt(a) && !isHtmlFile(a) && (TEXT_EXT.test(a.name) || /^text\//i.test(a.mime))

/** Bare file name -> `/media/:id` of every image attachment of the same message. Nothing else can ever be shown as an image. */
export function siblingImages(self: AttachmentRefT, all: readonly AttachmentRefT[]): MdImages {
  const m = new Map<string, string>()
  for (const a of all)
    if (a.kind === 'image' && a.media_id !== self.media_id) m.set(a.name, `${mediaUrl(a.media_id)}?c=2`)
  return m
}

export type Chunk = { text: string; firstHeading: number }
export type Heading = { level: number; text: string; index: number; chunk: number }

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*\r?$/

const SETEXT = /^ {0,3}(=+|-+)[ \t]*\r?$/
/** A line that can be the text of an underlined heading: plain paragraph text, not a block of another kind. */
const PARA = /^ {0,3}(?!\d{1,9}[.)](?:\s|$))[^\s>#`~*+\-=|<].*\S/

/** Plain text of a heading line: inline markers and link syntax removed, enough for an outline label. */
const label = (s: string) =>
  s
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim()

/**
 * Whether a drawn heading is one of `splitDoc`'s outline entries. `lines` is the source it was drawn from and `map` the heading
 * token's `[first, end)` lines: an entry starts its line with the `#` (a quoted or list-marked `> ## x` / `- ## x` does not),
 * or is a paragraph line underlined by `===` / `---` at the start of its line.
 */
export function isOutlineHeading(lines: readonly string[], map: readonly [number, number] | null): boolean {
  if (!map) return false
  if (HEADING.test(lines[map[0]] ?? '')) return true
  return SETEXT.test(lines[map[1] - 1] ?? '') && PARA.test(lines[map[1] - 2] ?? '')
}

/**
 * Cuts the source into chunks and lists the headings, in one pass over the lines (cheap enough for tens of MB; the parser
 * only ever sees one chunk). A chunk never ends inside a fenced block. Under LARGE_BYTES there is one chunk.
 */
export function splitDoc(src: string, chunkBytes = CHUNK_BYTES): { chunks: Chunk[]; headings: Heading[] } {
  const lines = src.split('\n')
  const chunks: Chunk[] = []
  const headings: Heading[] = []
  const whole = src.length <= LARGE_BYTES
  let buf: string[] = []
  let size = 0
  let fence: string | null = null
  let start = 0
  let prev = ''
  const flush = () => {
    chunks.push({ text: buf.join('\n'), firstHeading: start })
    buf = []
    size = 0
    start = headings.length
  }
  for (const line of lines) {
    // A backtick fence's info string cannot contain a backtick, so a line like ```a``` is inline code, not a fence.
    const m = FENCE.exec(line)
    const f = m && m[1]?.[0] === '`' && line.slice(m[0].length).includes('`') ? null : m
    if (f) {
      const mark = f[1] as string
      if (fence === null) fence = mark
      else if (mark[0] === fence[0] && mark.length >= fence.length && /^[ \t]*\r?$/.test(line.slice(f[0].length)))
        fence = null
    } else if (fence === null) {
      const h = HEADING.exec(line)
      const u = h ? null : SETEXT.exec(line)
      const level = h ? (h[1] as string).length : u && PARA.test(prev) ? ((u[1] as string)[0] === '=' ? 1 : 2) : 0
      if (level)
        headings.push({ level, text: label(h ? (h[2] as string) : prev), index: headings.length, chunk: chunks.length })
    }
    prev = fence === null && !f ? line : ''
    buf.push(line)
    size += line.length + 1
    if (!whole && fence === null && size >= chunkBytes && line.trim() === '') flush()
  }
  if (buf.length || chunks.length === 0) flush()
  return { chunks, headings }
}
