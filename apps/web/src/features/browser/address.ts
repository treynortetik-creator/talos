// What the owner typed in the address bar, as a web address to open. Only http and https are opened from here: anything else with a
// scheme (javascript:, data:, file:) is refused, a bare host gets https:// (http:// for localhost, 127.0.0.1 and [::1]), and text
// that is not an address (it has a space, or no dot and is not local) is searched for.
import { BROWSER_URL_MAX, isBrowserNavUrl } from '@talos-app/protocol'

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i
const searchUrl = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q).replace(/%20/g, '+')}`

export function addressToUrl(text: string): { ok: true; url: string } | { ok: false } {
  const t = text.trim()
  if (t === '' || t.length > BROWSER_URL_MAX) return { ok: false }
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^/]*:\d+(\/|$)/.test(t) && !/^\[/.test(t)
  const local = !hasScheme && LOCAL.test(t)
  // a scheme is an address whatever follows (and is judged below); without one, it needs to look like a host
  if (!hasScheme && !local && (/\s/.test(t) || !/^[^/?#\s]*\.[^/?#\s]/.test(t))) {
    const url = searchUrl(t)
    return url.length <= BROWSER_URL_MAX && isBrowserNavUrl(url) ? { ok: true, url } : { ok: false }
  }
  if (hasScheme && /\s/.test(t)) return { ok: false }
  const withScheme = hasScheme ? t : `${local ? 'http' : 'https'}://${t}`
  try {
    const u = new URL(withScheme)
    return isBrowserNavUrl(u.href) ? { ok: true, url: u.href } : { ok: false }
  } catch {
    return { ok: false }
  }
}
