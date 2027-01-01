// The built web app's static files: content types, and byte ranges for the clips WebKit plays.
import { createHash } from 'node:crypto'
import { readFileSync, type Stats, statSync } from 'node:fs'
import { extname, normalize, resolve, sep } from 'node:path'
import { appCsp } from '@talos-app/protocol'
import { parseRange } from './media.ts'

const asBody = (b: Uint8Array): BodyInit => b as unknown as BodyInit

// Key by the actual file, including .br and .gz. Hono writes the buffer (or a range view) directly to the socket.
const CACHE_BYTES = 2 * 1024 * 1024
const files = new Map<string, { version: string; bytes: Buffer<ArrayBuffer> }>()
let held = 0

function fileBytes(path: string, stat: Stats) {
  const version = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
  const hit = files.get(path)
  if (hit) {
    files.delete(path)
    if (hit.version === version) {
      files.set(path, hit) // most recently used last
      return hit.bytes
    }
    held -= hit.bytes.length
  }
  const bytes = readFileSync(path)
  if (bytes.length > CACHE_BYTES) return bytes
  for (const [name, entry] of files) {
    if (held + bytes.length <= CACHE_BYTES && files.size < 1024) break
    files.delete(name)
    held -= entry.bytes.length
  }
  files.set(path, { version, bytes })
  held += bytes.length
  return bytes
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.bcmap': 'application/octet-stream',
}

/** What the browser said it wants: a part of the file (`range`, only while it is still `ifRange`), or nothing if it has `ifNoneMatch`. */
export type FileAsk = {
  acceptEncoding?: string
  range?: string
  ifRange?: string
  ifNoneMatch?: string
  origin?: string
  /** The page's address, when the shell answers for it (csp.ts). */
  page?: string
}

function encodedBytes(abs: string, accept: string, headers: Record<string, string>) {
  const weights = new Map<string, number>()
  for (const item of accept.toLowerCase().split(',')) {
    const [name, q = '1'] = item.trim().split(/\s*;\s*q\s*=\s*/)
    weights.set(name, Number(q))
  }
  const weight = (name: string) => weights.get(name) ?? weights.get('*') ?? 0
  for (const name of ['br', 'gzip'].sort((a, b) => weight(b) - weight(a))) {
    if (!(weight(name) > 0) || weight(name) < (weights.get('identity') ?? 0)) continue
    const file = abs + (name === 'br' ? '.br' : '.gz')
    const stat = statSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) continue
    headers['Content-Encoding'] = name
    return fileBytes(file, stat)
  }
  return null
}

/** A proxy that packs an answer marks its tag weak (`W/`): it is still the same file. */
export const hasTag = (header: string | undefined, tag: string) =>
  !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)

export function fileResponse(root: string, rel: string, ask: FileAsk = {}): Response | null {
  const abs = resolve(root, `.${sep}${normalize(rel).replace(/^([/\\]|\.\.[/\\]?)+/, '')}`)
  if (abs !== root && !abs.startsWith(root + sep)) return null
  try {
    const stat = statSync(abs)
    if (!stat.isFile()) return null
    const ext = extname(abs).toLowerCase()
    // Source maps are built for a fixer to read a minified stack. They are never served: nobody needs them off this host.
    if (ext === '.map') return null
    const hashed = rel.startsWith('/assets/')
    const headers: Record<string, string> = {
      'Content-Type': TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Accept-Ranges': 'bytes',
    }
    const compressible = ext === '.js' || ext === '.mjs' || ext === '.css'
    if (compressible) headers.Vary = 'Accept-Encoding'
    const encoded =
      compressible && !ask.range && ask.acceptEncoding ? encodedBytes(abs, ask.acceptEncoding, headers) : null
    const bytes = encoded ?? fileBytes(abs, stat)
    if (ask.origin && abs === resolve(root, 'index.html'))
      headers['Content-Security-Policy'] = appCsp(ask.origin, bytes.toString('utf8'), ask.page)
    // Files without a hash in their name are asked for at every start. With a tag, one that has not changed is not sent again.
    // A relay restart can change the page's policy without changing its bytes. WebKit may keep the old policy on a 304.
    if (!hashed || compressible) {
      const hash = createHash('sha256')
        .update(bytes)
        .update(headers['Content-Security-Policy'] ?? '')
      headers.ETag = `"${hash.digest('base64url').slice(0, 27)}"`
    }
    if (headers.ETag && !ask.range && hasTag(ask.ifNoneMatch, headers.ETag))
      return new Response(null, { status: 304, headers })
    // WebKit's media loader probes video with a byte range and expects 206 + Content-Range.
    const range = parseRange(ask.ifRange && ask.ifRange !== headers.ETag ? undefined : ask.range, bytes.length)
    if (range === 'unsatisfiable')
      return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${bytes.length}` } })
    if (range) {
      const part = bytes.subarray(range.start, range.end + 1)
      return new Response(asBody(part), {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${range.start}-${range.end}/${bytes.length}`,
          'Content-Length': String(part.length),
        },
      })
    }
    return new Response(bytes, { status: 200, headers })
  } catch {
    return null
  }
}
