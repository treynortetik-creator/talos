// What the owner typed in the address bar, as a web address to open. Only http and https are opened from here: anything else with a
// scheme (javascript:, data:, file:) is refused, and a bare host gets https://.
import { BROWSER_URL_MAX, isBrowserNavUrl } from '@talos-app/protocol'

export function addressToUrl(text: string): { ok: true; url: string } | { ok: false } {
  const t = text.trim()
  if (t === '' || t.length > BROWSER_URL_MAX || /\s/.test(t)) return { ok: false }
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[^/]*:\d+(\/|$)/.test(t) ? t : `https://${t}`
  try {
    const u = new URL(withScheme)
    return isBrowserNavUrl(u.href) ? { ok: true, url: u.href } : { ok: false }
  } catch {
    return { ok: false }
  }
}
