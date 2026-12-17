// The built web app's static files: content types, and byte ranges for the clips WebKit plays.
import { readFileSync, statSync } from 'node:fs'
import { extname, normalize, resolve, sep } from 'node:path'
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

export function fileResponse(root: string, rel: string, rangeHeader?: string): Response | null {
  const abs = resolve(root, `.${sep}${normalize(rel).replace(/^([/\\]|\.\.[/\\]?)+/, '')}`)
  if (abs !== root && !abs.startsWith(root + sep)) return null
  try {
    if (!statSync(abs).isFile()) return null
    const ext = extname(abs).toLowerCase()
    // Source maps are built for a fixer to read a minified stack. They are never served: nobody needs them off this host.
    if (ext === '.map') return null
    const hashed = rel.startsWith('/assets/')
    const bytes = readFileSync(abs)
    const headers: Record<string, string> = {
      'Content-Type': TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Accept-Ranges': 'bytes',
    }
    // WebKit's media loader probes video with a byte range and expects 206 + Content-Range.
    const range = parseRange(rangeHeader, bytes.length)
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
