// Join invites: the text a person pastes (or taps) to join a server someone else hosts, and the one signed string that proves
// the joiner holds the key it asks the relay to trust. The parser is for the INVITE only; path inputs never go through it
// (a stripped dot or quote can change a real folder name). The test vectors in test-vectors/invite-parse.json are shared with
// the Swift twin in the Mac app: change a rule here and a vector there in the same commit.

/** The one sentence for text that is not an invite. Shared by the CLI and the vectors. */
export const INVITE_NOT_AN_INVITE = "That doesn't look like a Talos invite link."

/** What the joiner signs for POST /bridge/join: `talos-join/1|<relay host>|<code>`, with the key being enrolled. */
export const JOIN_SIG_DOMAIN = 'talos-join/1'
export const joinSigString = (relayHost: string, code: string): string => `${JOIN_SIG_DOMAIN}|${relayHost}|${code}`

/**
 * What a Mac signs with the key a relay trusts NOW, to be let replace that key by an invite: `talos-join-replace/1|<relay host>|<code>|<new
 * public key>`. It names the host, the one-time code and the new key, so it cannot be moved to another relay, another invite or another key.
 */
export const JOIN_REPLACE_SIG_DOMAIN = 'talos-join-replace/1'
export const joinReplaceSigString = (relayHost: string, code: string, newPubkeyB64: string): string =>
  `${JOIN_REPLACE_SIG_DOMAIN}|${relayHost}|${code}|${newPubkeyB64}`

/** A join code is what `relay invite` mints: 128 random bits, base64url (22 characters). Longer codes are tolerated up to 128. */
export const JOIN_CODE_RE = /^[A-Za-z0-9_-]{16,128}$/

export type ParsedInvite = {
  /** `host` or `host:port`, lowercase, the default port dropped. This is the host the join signature names. */
  host: string
  /** `https://<host>`, or `http://<host>` for a loopback host only. */
  origin: string
  /** The code from `#c=<code>`, or null when the text named a server only. */
  code: string | null
}

// What people wrap a pasted link in, or a chat app adds: straight and smart quotes, angle brackets, a parenthesis, invisible
// spaces. Each side is stripped on its own, so a closer that lost its opener (or the reverse) still goes. `[` and `]` stay
// (an IPv6 host needs them). Trailing . , ; : ) ! ? come from linkified sentences; none of them can end a host or a code.
const LEAD = /^[\s"'\u201c\u201d\u2018\u2019<(\u200b-\u200d\u2060\ufeff]+/
const TRAIL = /[\s"'\u201c\u201d\u2018\u2019>).,;:!?\u200b-\u200d\u2060\ufeff]+$/

const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

function validHost(hostname: string): boolean {
  if (hostname.startsWith('[')) return hostname === '[::1]' // loopback only; no other IPv6 literal is a Talos relay name
  const labels = hostname.split('.')
  if (labels.length === 4 && labels.every((l) => /^\d+$/.test(l))) return hostname === '127.0.0.1' // no other IP address names a relay
  if (labels.length < 2) return hostname === 'localhost' // a real relay name has a dot
  return hostname.length <= 253 && labels.every((l) => HOST_LABEL.test(l))
}

const isLoopback = (hostname: string) => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'

/**
 * An invite that only a developer's own machine can mean: plain http, or a loopback host (the part before any port). The parser
 * reads these (tests and local relays use them); `talos-app join` refuses them unless told `--dev`. The vectors mark them `dev_only`.
 */
export function isDevInvite(p: ParsedInvite): boolean {
  return p.origin.startsWith('http:') || isLoopback(p.host.replace(/:\d+$/, ''))
}

/** The host part of an authority, as typed: `host`, `host:port` or `[v6]:port`. */
function typedHost(authority: string): string {
  if (authority.startsWith('[')) return authority.slice(0, authority.indexOf(']') + 1)
  const i = authority.indexOf(':')
  return i < 0 ? authority : authority.slice(0, i)
}

/** The invite in `text`, or null. Never throws. */
export function parseInvite(text: string): ParsedInvite | null {
  if (typeof text !== 'string' || text.length > 2048) return null
  let s = text
  // wrappers and trailing punctuation come off in any order (`<link>.` and `"link".` both occur), so loop until nothing moves
  for (;;) {
    const next = s.replace(LEAD, '').replace(TRAIL, '')
    if (next === s) break
    s = next
  }
  // ASCII only (no look-alike letters, no invisible characters inside), and no percent escapes: nothing the URL parser would rewrite
  if (s === '' || /\s|%|[^\x21-\x7E]/.test(s)) return null
  const m = /^(?:([A-Za-z]+):\/\/)?([^/?#@\s]+)(\/[^?#\s]*)?(?:#c=([^#\s&]*))?$/.exec(s)
  if (!m) return null
  const [, schemeRaw, authority, path, fragment] = m
  const scheme = (schemeRaw ?? 'https').toLowerCase()
  if (scheme !== 'https' && scheme !== 'http') return null
  if (path !== undefined && !/^\/(?:join\/?)?$/i.test(path)) return null
  let url: URL
  try {
    url = new URL(`${scheme}://${authority}`)
  } catch {
    return null
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
  if (url.port === '0') return null
  const hostname = url.hostname
  // the parser rewrites odd spellings (0x7f.1, 127.1, 2130706433, 010.0.0.1); an invite names its host in the plain form or not at all
  if (hostname !== (authority ? typedHost(authority).toLowerCase() : '') || !validHost(hostname)) return null
  if (scheme === 'http' && !isLoopback(hostname)) return null // plain http would carry the code in the clear
  if (fragment !== undefined && !JOIN_CODE_RE.test(fragment)) return null
  return { host: url.host, origin: `${scheme}://${url.host}`, code: fragment ?? null }
}
