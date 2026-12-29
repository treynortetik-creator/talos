// Optional ntfy topic: a phone push that does not depend on Web Push. Only health
// templates go here, and only the same fixed template text the Web Push carries. The topic URL is a capability, so it is
// never logged, never returned by any route, and a failure logs the error name only.
import type { Logger } from '../services.ts'

export interface NtfySink {
  /** `text` is a fixed template string; `title` is the agent name. */
  send(text: string, title: string): Promise<boolean>
}

export const NTFY_TIMEOUT_MS = 5_000

/**
 * A header value fetch will send: printable ASCII as it is, anything else (a name like "Ζεύς 🛠", a line break) as one
 * RFC 2047 encoded word, which ntfy documents for every header (R1-5). Unencoded, a character past Latin-1 makes fetch
 * throw a TypeError and the alert never leaves.
 */
export function headerValue(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) && !v.includes('=?') ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`
}

export function createNtfySink(o: {
  url: string
  token?: string | undefined
  fetch?: typeof fetch
  log: Logger
}): NtfySink {
  const doFetch = o.fetch ?? fetch
  const once = async (text: string, title: string) => {
    const res = await doFetch(o.url, {
      method: 'POST',
      body: text,
      headers: {
        Title: headerValue(title),
        Tags: 'warning',
        ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
      },
      signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
      redirect: 'error',
    })
    // drain so the connection can be reused; the body is never read into a log
    await res.arrayBuffer().catch(() => undefined)
    if (!res.ok) throw new Error(`ntfy answered ${res.status}`)
  }
  return {
    async send(text, title) {
      let failure: unknown
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await once(text, title)
          return true
        } catch (e) {
          failure = e
        }
      }
      o.log.warn({ err: failure instanceof Error ? failure.name : 'error' }, 'ntfy alert failed')
      return false
    },
  }
}
