// A page that goes into the chat takes the files beside it along. The app shows it in a locked frame that loads nothing (protocol csp.ts
// PAGE_CSP), so a page whose colors stand in their own style.css came without any. Here its stylesheets, scripts and pictures are written into
// it before it is sent. The caller reads each file (media.ts): only from the page's own folder, by the rules for any file that is sent.
// A web address, a file that is not there or one that is too big stays as it is in the page.

/** The kinds a page may take along, by what names them in it. */
const STYLE = /\.css$/i
const SCRIPT = /\.m?js$/i
const PICTURE = /\.(png|jpe?g|gif|webp|svg)$/i

/** The plain path a page's `href` or `src` names below its own folder, or null for an address, a path out of it, or a hidden file. */
export function besidePage(raw: string | null, kind: RegExp): string | null {
  const bare = (raw ?? '').trim().split(/[?#]/)[0] ?? ''
  if (!bare || bare.startsWith('/') || /^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.includes('\\')) return null
  let path: string
  try {
    path = decodeURIComponent(bare).replace(/^(\.\/)+/, '')
  } catch {
    return null
  }
  return kind.test(path) && !path.split('/').some((p) => !p || p.startsWith('.')) ? path : null
}

const utf8 = (bytes: Uint8Array): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes)

/**
 * `page` with what it names written into it, or `page` itself when there is nothing to take along. `read` gives a file's bytes when it may be
 * sent and has at most `room` bytes, else null. The result is never over `max` bytes.
 */
export function withFilesBeside(
  page: Uint8Array,
  max: number,
  read: (path: string, room: number) => { bytes: Uint8Array; mime: string } | null,
): Uint8Array {
  let left = max - page.length
  let taken = 0
  const take = (raw: string | null, kind: RegExp, write: (f: { bytes: Uint8Array; mime: string }) => string) => {
    const path = besidePage(raw, kind)
    const file = path && left > 0 ? read(path, left) : null
    if (!file) return null
    try {
      const text = write(file)
      const size = Buffer.byteLength(text) + 100 // the tags around it
      if (size > left) return null
      left -= size
      taken++
      return text
    } catch {
      return null // not text
    }
  }
  const late: string[] = []
  try {
    const out = new HTMLRewriter()
      .on('link[rel][href]', {
        element(el) {
          const rel = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/)
          if (!rel.includes('stylesheet') || rel.includes('alternate')) return
          const css = take(el.getAttribute('href'), STYLE, (f) => utf8(f.bytes))
          if (css === null || /<\/style/i.test(css)) return
          const media = (el.getAttribute('media') ?? '').replace(/["&<>]/g, '')
          el.replace(`<style${media ? ` media="${media}"` : ''}>${css}</style>`, { html: true })
        },
      })
      .on('script[src]', {
        element(el) {
          const js = take(el.getAttribute('src'), SCRIPT, (f) =>
            utf8(f.bytes)
              .replace(/<\/(script)/gi, '<\\/$1')
              .replace(/<!--/g, '<\\!--'),
          )
          if (js === null) return
          const module = (el.getAttribute('type') ?? '').toLowerCase() === 'module'
          // one that waits for the page to be read whole has to come after it: written in place it would run too early
          if (!module && (el.hasAttribute('defer') || el.hasAttribute('async'))) {
            late.push(`<script>${js}</script>`)
            el.remove()
          } else el.replace(`<script${module ? ' type="module"' : ''}>${js}</script>`, { html: true })
        },
      })
      .on('img[src]', {
        element(el) {
          const src = take(
            el.getAttribute('src'),
            PICTURE,
            (f) => `data:${f.mime};base64,${Buffer.from(f.bytes).toString('base64')}`,
          )
          if (src !== null) el.setAttribute('src', src)
        },
      })
      .onDocument({
        end(end) {
          for (const s of late) end.append(s, { html: true })
        },
      })
      .transform(utf8(page))
    const bytes = new TextEncoder().encode(out)
    return taken > 0 && bytes.length <= max ? bytes : page
  } catch {
    return page // not UTF-8, or not a page: it goes as it is
  }
}
