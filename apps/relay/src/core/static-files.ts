// The built web app's static files: content types, and byte ranges for the clips WebKit plays.
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { extname, normalize, resolve, sep } from 'node:path'
import { appCsp } from '@talos-app/protocol'
import { parseRange } from './media.ts'

const asBody = (b: Uint8Array): BodyInit => b as unknown as BodyInit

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
  '.map': 'application/json; charset=utf-8',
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
}

function encodedFile(abs: string, accept: string, headers: Record<string, string>) {
  const weights = new Map<string, number>()
  for (const item of accept.toLowerCase().split(',')) {
    const [name, q = '1'] = item.trim().split(/\s*;\s*q\s*=\s*/)
    weights.set(name, Number(q))
  }
  const weight = (name: string) => weights.get(name) ?? weights.get('*') ?? 0
  for (const name of ['br', 'gzip'].sort((a, b) => weight(b) - weight(a))) {
    if (!(weight(name) > 0) || weight(name) < (weights.get('identity') ?? 0)) continue
    const file = abs + (name === 'br' ? '.br' : '.gz')
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) continue
    headers['Content-Encoding'] = name
    return file
  }
  return abs
}

/** A proxy that packs an answer marks its tag weak (`W/`): it is still the same file. */
export const hasTag = (header: string | undefined, tag: string) =>
  !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)

export function fileResponse(root: string, rel: string, ask: FileAsk = {}): Response | null {
  const abs = resolve(root, `.${sep}${normalize(rel).replace(/^([/\\]|\.\.[/\\]?)+/, '')}`)
  if (abs !== root && !abs.startsWith(root + sep)) return null
  try {
    if (!statSync(abs).isFile()) return null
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
    const bytes = readFileSync(
      compressible && !ask.range && ask.acceptEncoding ? encodedFile(abs, ask.acceptEncoding, headers) : abs,
    )
    if (ask.origin && abs === resolve(root, 'index.html'))
      headers['Content-Security-Policy'] = appCsp(ask.origin, bytes.toString('utf8'))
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
