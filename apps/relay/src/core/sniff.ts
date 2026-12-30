// MIME sniffing from magic bytes (spec 5.4). The relay does not take an uploader's Content-Type for the type: a `.html` file
// claiming `image/png` is stored and served as HTML (an attachment, in a sandbox). The one exception is `bridgeMime` below.

import { TEXT_FILE_TYPES } from '@talos-app/protocol'

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v)
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to))

function isMostlyText(b: Uint8Array): boolean {
  const n = Math.min(b.length, 4096)
  for (let i = 0; i < n; i++) {
    const c = b[i] as number
    if (c === 0) return false
    if (c < 9 || (c > 13 && c < 32)) return false
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, n))
    return true
  } catch {
    // a multi-byte character may be cut at the 4096 boundary
    return n < b.length
  }
}

/** A UTF-16 byte-order mark: the text decoder to use, or null. Checked before MPEG, whose sync word is also FF Fx. */
function utf16Bom(b: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le'
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be'
  return null
}

/** An MPEG audio frame header: sync, a real version and layer, and a valid bitrate and sample-rate index. */
function isMpegFrame(b: Uint8Array): boolean {
  if (b[0] !== 0xff || ((b[1] as number) & 0xe0) !== 0xe0) return false
  if ((((b[1] as number) >> 3) & 3) === 1) return false // version 01 is reserved
  if ((((b[1] as number) >> 1) & 3) === 0) return false // layer 00 is reserved
  if (b.length > 2) {
    if ((b[2] as number) >> 4 === 0x0f) return false // bitrate index 1111 is invalid
    if ((((b[2] as number) >> 2) & 3) === 3) return false // sample-rate index 11 is reserved
  }
  return true
}

/**
 * @param claimed the uploader's Content-Type; only used to choose between audio and video for containers that can be
 *   either (WebM, MP4), and to keep a file labelled as a page or as text from becoming an SVG because of what follows its
 *   opening comment. Never to widen what is served.
 */
export function sniffMime(bytes: Uint8Array, claimed = ''): string {
  const c = claimed.split(';')[0]?.trim().toLowerCase() ?? ''
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (ascii(bytes, 0, 6) === 'GIF87a' || ascii(bytes, 0, 6) === 'GIF89a') return 'image/gif'
  if (ascii(bytes, 0, 4) === 'RIFF') {
    const kind = ascii(bytes, 8, 12)
    if (kind === 'WEBP') return 'image/webp'
    if (kind === 'WAVE') return 'audio/wav'
    if (kind === 'AVI ') return 'video/x-msvideo'
  }
  if (ascii(bytes, 0, 5) === '%PDF-') return 'application/pdf'
  if (ascii(bytes, 0, 4) === 'OggS') return c.startsWith('video/') ? 'video/ogg' : 'audio/ogg'
  if (ascii(bytes, 0, 4) === 'fLaC') return 'audio/flac'
  if (ascii(bytes, 0, 3) === 'ID3' || (!utf16Bom(bytes) && isMpegFrame(bytes))) return 'audio/mpeg'
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return c.startsWith('audio/') ? 'audio/webm' : 'video/webm'
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12)
    if (brand === 'M4A ' || brand === 'M4B ' || c === 'audio/mp4' || c === 'audio/x-m4a') return 'audio/mp4'
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (brand === 'qt  ') return 'video/quicktime'
    if (brand.startsWith('heic') || brand.startsWith('heix') || brand === 'mif1') return 'image/heic'
    return 'video/mp4'
  }
  if (ascii(bytes, 0, 4) === 'PK\x03\x04') return 'application/zip'
  const bom = utf16Bom(bytes)
  if (bom || isMostlyText(bytes)) {
    const head = textHead(bytes, bom)
    if (/^<\?xml[\s\S]*?<svg[\s>]/.test(head) || /^<svg[\s>]/.test(head) || /^<!doctype svg/.test(head))
      return 'image/svg+xml'
    if (head.startsWith('<!--') && !c.startsWith('text/') && !TEXT_FILE_TYPES.has(c) && svgAfterComments(bytes, bom))
      return 'image/svg+xml'
    if (PAGE_OPEN.test(head) || /<script[\s>]/.test(head)) return 'text/html'
    if (head.startsWith('{') || head.startsWith('[')) return 'application/json'
    return 'text/plain'
  }
  return 'application/octet-stream'
}

/** How far into a file `svgAfterComments` looks: room for a long licence comment, and a fixed cost for any upload. */
const COMMENT_SCAN_BYTES = 64 * 1024

/**
 * True when the first element after the opening comments is `<svg`. Strict, because the answer turns a file that may be a page
 * into an image: only comments, white space and a plain `<!doctype svg ...>` may come first, and each must end at the same
 * place for an HTML parser as for an XML one. So `<!-->`, `<!--->`, `--` inside a comment (which covers `--!>`) and a doctype
 * with declarations are refused. One pass over a bounded window.
 */
function svgAfterComments(bytes: Uint8Array, bom: 'utf-16le' | 'utf-16be' | null): boolean {
  const s = new TextDecoder(bom ?? 'utf-8').decode(bytes.subarray(0, COMMENT_SCAN_BYTES))
  const space = /[ \t\r\n]*/y
  const doctype = /<!doctype[ \t\r\n]+svg(?:[ \t\r\n][^<>[]*)?>/iy
  let at = 0
  let sawDoctype = false
  for (;;) {
    space.lastIndex = at
    space.test(s)
    at = space.lastIndex
    if (s.startsWith('<!--', at)) {
      const body = at + 4
      if (s.startsWith('>', body) || s.startsWith('->', body)) return false
      const end = s.indexOf('--', body)
      if (end < 0 || s[end + 2] !== '>') return false
      at = end + 3
      continue
    }
    doctype.lastIndex = at
    if (!sawDoctype && doctype.test(s)) {
      sawDoctype = true
      at = doctype.lastIndex
      continue
    }
    return /^<svg[ \t\r\n>/]/i.test(s.slice(at, at + 5))
  }
}

/** The first lines of a text file, decoded, without a BOM or leading white space, in lower case. */
function textHead(bytes: Uint8Array, bom: ReturnType<typeof utf16Bom>): string {
  return new TextDecoder(bom ?? 'utf-8')
    .decode(bytes.subarray(0, bom ? 4096 : 2048))
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase()
}

const PAGE_OPEN =
  /^(<!doctype html|<(html|head|body|script|iframe|style|meta|link|a|div|p|img|h[1-6]|table|form|svg)[\s>/])/

/**
 * True when the text opens with a page tag, as opposed to merely mentioning `<script` further down (a code sample in a
 * Markdown note). `sniffMime` still calls the latter HTML, because a real page may open with a `<title>`, a comment or an
 * XML prolog; only a caller that knows the file was labelled as text may use this to keep it text.
 */
export function opensWithPageTag(bytes: Uint8Array): boolean {
  const bom = utf16Bom(bytes)
  return PAGE_OPEN.test(textHead(bytes, bom))
}

/**
 * The type of a file the Mac uploads. The Mac names HTML by the file's extension, and a real page need not open with
 * anything the byte check knows (a comment or a `<title>` first), which left it stored as text that no page view serves.
 * So anything the Mac calls HTML is stored as HTML, which is only ever served sandboxed, unless the bytes carry a known
 * signature (an image, a PDF, audio, video): a page in Latin-1 or UTF-16 is not strict UTF-8 text and must still open.
 */
export function bridgeMime(sniffed: string, claimed = ''): string {
  const saysHtml = claimed.split(';')[0]?.trim().toLowerCase() === 'text/html'
  return saysHtml && ['text/plain', 'application/json', 'image/svg+xml', 'application/octet-stream'].includes(sniffed)
    ? 'text/html'
    : sniffed
}

/** Types shown inline; everything else, including SVG and HTML, is an attachment (spec 5.4). */
export function isInlineMime(mime: string): boolean {
  return (
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'application/pdf'].includes(
      mime,
    ) || mime.startsWith('audio/')
  )
}

/** Audio is a voice note only when a recording sent its length; an audio file the owner attaches is plain audio. */
export function kindForMime(
  mime: string,
  durationMs?: number,
): 'image' | 'audio' | 'voice_note' | 'video' | 'html' | 'file' {
  if (mime === 'text/html') return 'html'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return durationMs ? 'voice_note' : 'audio'
  if (mime.startsWith('video/')) return 'video'
  return 'file'
}
