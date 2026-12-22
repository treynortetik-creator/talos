// Redaction for `talos-app report` and `talos-app logs`, and for the bug reporter (in the app, and the relay's webhook): text
// that leaves the Mac or the relay must carry no key, token or code.
// It is a net, not a proof: the report tells the owner to read it before sharing.

export type RedactOptions = {
  /** Folders to show as `~` / `$TALOS_APP_HOME` instead of the real path (the user's name is in them). */
  userHome?: string
  appHome?: string
  /**
   * The bridge's logger (#1812): only the credential-shaped rules run. The generic long-string rule and the connection-id rule stay out,
   * so ids, UUIDs, hashes and long names stay readable in bridge.log. Without it the output is what every other caller has always had.
   */
  log?: boolean
  /**
   * TEST ONLY: run without the bare-base64-with-slash rule (#2079). The rule only adds cuts, so this is what redact() did before it;
   * test/redact-base64-false-cuts.test.ts compares the two over paths and URLs. No caller outside tests sets it.
   */
  withoutBase64Slash?: boolean
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Bounds that keep every rule linear (reviewed against 40,000-character adversarial input): a secret name may have up to 256
 * characters on each side of its keyword; a query parameter name up to 16 dotted groups of up to 32 characters. A longer name is
 * not read as a secret name (pinned in test/redact-overreach.test.ts, "known limits").
 */
/** Names whose value is a secret: BOT_TOKEN=, client_secret=, "access_token":, x-api-key:, db_password = ... */
const SECRET_NAME =
  '(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,256}(?:authorization|token|secret|passw(?:or)?d|passphrase|cookie|pkcs8|enroll_code|setup_code|api[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]{0,256}'
/** An AWS access key id (long-term AKIA, temporary ASIA): not part of a longer capitals-and-digits run, but lower-case letters glued to it (keyAKIA...) do not hide it. */
const AWS_KEY_ID = /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g

/**
 * An AWS secret access key on its own is 40 characters with slashes, so neither its name nor the 32-character rule (which
 * stops at a slash, to keep paths) catches it. On a line that also carries an access key id it is redacted wherever it stands. On its
 * own it is cut only when it is bare (set off by white space, a quote or the like, no slash first) and does not read as a path (see
 * SLASH_BASE64). Where a `=` or `:` follows it on a key-id line, the value after that goes too (the pair
 * may be written either way round): a CSV
 * export or a pasted credential pair, never an ordinary path.
 */
function awsPairs(t: string): string {
  return t
    .split('\n')
    .map((line) =>
      line.search(AWS_KEY_ID) < 0
        ? line
        : line.replace(AWS_KEY_ID, '[redacted]').replace(/(?=([A-Za-z0-9+/]{40,}))\1/g, '[redacted]'),
    )
    .join('\n')
}

/**
 * A query-string parameter name that carries a secret: token, secret, password, api key, signature and the like, with any
 * prefix or suffix (x-api-key, refresh_token, X-Amz-Signature). The long words match inside a name; the short ones that sit
 * inside ordinary words (key in keyboard, code in codec, auth in author) only as a whole word between - _ . separators.
 */
const QUERY_SECRET_NAME =
  '(?:[A-Za-z0-9_.-]{0,256}(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|credential|signature)[A-Za-z0-9_.-]{0,256}|(?:key|code)|(?:[A-Za-z0-9]{1,32}[_.-]){0,16}(?:sig|pwd|auth|session(?:[_-]?id)?)(?:[_.-][A-Za-z0-9]{1,32}){0,16}|(?:[A-Za-z0-9]{1,32}[_.-]){0,16}(?:client|oauth|auth|access|app|application|api|license|licence|invite|invitation|verification|verify|otp|refresh|login|activation|pairing|setup|enroll|device|user|service|account|master|signing|encryption)[_.-](?:key|code)(?:[_.-][A-Za-z0-9]{1,32}){0,16})'

/**
 * Splits a command line into the parts a shell runs separately (; && || | newline), keeping the separators. A separator inside
 * single or double quotes (or after a backslash) is part of a value, not a split.
 */
function splitCommands(t: string): string[] {
  const out: string[] = []
  let cur = ''
  let q = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i] as string
    if (c === '\\' && q !== "'" && i + 1 < t.length) {
      cur += c + t[++i]
      continue
    }
    if (q) {
      if (c === q) q = ''
      cur += c
    } else if (c === '"' || c === "'") {
      q = c
      cur += c
    } else if (c === ';' || c === '\n' || c === '|' || (c === '&' && t[i + 1] === '&')) {
      const sep = (c === '|' || c === '&') && t[i + 1] === c ? c + c : c // || and && are one separator
      i += sep.length - 1
      out.push(cur, sep)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}
// the tool word at the start of a part or after a space or an opening quote, with any path in front (/usr/bin/curl, ./curl)
const HTTP_TOOL = /(?:^|[\s("',])(?:[^\s"',()]*\/)?(?:curl|wget|http|https)\s/
const USER_FLAG = /(?<![\w-])(-u\s*|--user[=\s]\s*)("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"']+)/g

/**
 * -u / --user on a curl, wget or http command (not docker's or ssh's): user:password keeps the user and drops the password;
 * with no colon it is a bare user and stays; an empty user or an empty password drops the whole value (an API key is often
 * the user, `-u sk_live_x:`). A quoted value is taken whole.
 */
function redactUserFlags(t: string): string {
  return splitCommands(t)
    .map((part) =>
      !HTTP_TOOL.test(part)
        ? part
        : part.replace(USER_FLAG, (m, flag: string, value: string) => {
            const q = value[0] === '"' || value[0] === "'" ? value[0] : ''
            const inner = q ? value.slice(1, value.endsWith(q) && value.length > 1 ? -1 : undefined) : value
            const colon = inner.indexOf(':')
            if (colon < 0 || inner === '[redacted]') return m
            const user = inner.slice(0, colon)
            const pass = inner.slice(colon + 1)
            if (pass === '[redacted]') return m
            return `${flag}${q}${user && pass ? `${user}:[redacted]` : '[redacted]'}${q}`
          }),
    )
    .join('')
}

/**
 * A one-paste link code (`talos-link:<host>/<conn id>/<token>`, peer-link.ts) is a bearer credential for 15 minutes: it never rides in a
 * peer message, a report, a log tail, a share or the text sealed into a phone's notification. Everything up to a space or a closing quote goes.
 */
export const redactLinkCodes = (text: string): string =>
  text.replace(/talos-link:[^\s"'`<>)\]}]{1,400}/gi, 'talos-link:[redacted]')

/** The folders shown as `~` / `$TALOS_APP_HOME` (the first step of `redact`), for callers that must line text up with its redacted form. */
export function scrubHomes(text: string, o: RedactOptions = {}): string {
  let t = text
  // longest folder first, so $TALOS_APP_HOME (usually under ~) wins
  if (o.appHome) t = t.replace(new RegExp(escapeRe(o.appHome.replace(/\/+$/, '')), 'g'), '$TALOS_APP_HOME')
  if (o.userHome && o.userHome.length > 1) t = t.replace(new RegExp(escapeRe(o.userHome.replace(/\/+$/, '')), 'g'), '~')
  return t
}

/**
 * A segment between slashes that reads as a part of a path. One of: up to 6 characters (a mkdtemp suffix, an extension, a short
 * code); lower-case letters and digits (a folder name, a git sha); capitals and digits (README, SHA256SUMS); or a name written in
 * words (camelCase, PascalCase, with digits), told in one of two ways: half of its characters (6 in 10 from 18 characters on) sit
 * in words of 3+ letters (a capital and two lower-case letters, or three lower-case), or it is wholly word pieces (QuickActRun,
 * TalosAppCLI, Ed25519Point, iPhone15). Random base64 does neither but now and then (its lower-case runs are one or two long), and a plus
 * sign is never in a path. The pieces are read one after another with no backtracking across them: linear in the segment.
 */
function plainSegment(seg: string): boolean {
  if (seg.includes('+')) return false
  if (seg.length <= 6 || /^[a-z0-9]+$/.test(seg) || /^[A-Z0-9]+$/.test(seg)) return true
  let inWords = 0
  for (const m of seg.matchAll(/[A-Z]?[a-z]{3,}/g)) inWords += m[0].length
  if (inWords >= (seg.length >= 18 ? 0.6 : 0.5) * seg.length) return true
  const from = /^[a-z][A-Z]/.test(seg) ? 1 : 0 // iPhone15, eCommerce
  let at = from
  for (const m of seg
    .slice(from)
    .matchAll(/[A-Z]?[a-z]{2,}[0-9]*|[A-Z][a-z][0-9]{2,}|[A-Z]{2,}(?![a-z])[0-9]*|[A-Z][0-9]+/g)) {
    if (m.index + from !== at) return false
    at += m[0].length
  }
  return at === seg.length
}

/**
 * The rule reads only a BARE value: the run stands alone, set off from what is around it. Before it: the start of the text, white
 * space, a quote, or one of = : ( [ { , < > (never a letter, digit or one of . / @ - _ ~ \ % # ? &, which is how a host, a path, a
 * scoped package or a query value goes on). It does not start with a slash (an absolute path or a route: GET /v1/...). After it: the
 * end of the text, white space, a quote, one of , ; ) ] } < > or a full stop that ends a sentence (a full stop before letters is a file
 * extension). One regex with single-character look-around; the end test backtracks over the run at most once per start, and a start
 * needs the character before it to be none of the run's own, so the work is linear.
 */
const SLASH_BASE64 = /(?<![^\s"'`=:([{,<>])(?!\/)[A-Za-z0-9+/]{32,}={0,2}(?=$|[\s"'`,;)\]}<>]|\.(?:\s|$))/g
function slashBase64(m: string): string {
  // a slash written escaped (JSON's \/, a URL's %2F) is a slash (#2080); the cut is judged on the unescaped text
  const plain = m.replace(/\\\/|%2F/gi, '/').replace(/%2B/gi, '+')
  // no slash: the run rule below takes the run, unless a %2B split it (then it would see only short pieces)
  if (!plain.includes('/')) return /%2B/i.test(m) ? '[redacted]' : m
  const core = plain.replace(/(?:=|%3D)+$/i, '')
  if (!/[A-Z]/.test(core) || !/[a-z]/.test(core) || !/[0-9]/.test(core)) return m
  return core.split('/').every(plainSegment) ? m : '[redacted]'
}

// The same rule where a slash may also be written escaped, JSON's \/ or a URL's %2F or %2B (#2080): derived from the one above, so the two cannot drift.
const SLASH_BASE64_ESC = (() => {
  const src = SLASH_BASE64.source.replace(
    '(?!\\/)[A-Za-z0-9+/]{32,}={0,2}',
    '(?!\\/|\\\\/|%2F)(?:[A-Za-z0-9+/]|\\\\/|%2F|%2B){32,}(?:=|%3D){0,2}',
  )
  // if the rule above is edited so the replace finds nothing, fail at load rather than quietly lose the escaped forms
  if (src === SLASH_BASE64.source) throw new Error('SLASH_BASE64_ESC: the base rule changed; update its escaped twin')
  return new RegExp(src, 'gi')
})()

// ssh-keygen -N <new passphrase> and -P <old passphrase> (an empty one is no secret). The rule's one principle: reading quotes or
// separators may only ever PREVENT a cut when it is certain; when it is unsure, the value is cut. A quote counts only when every quote
// on the line pairs up; a separator counts only outside quotes and brackets, and only when the next word is scp, sftp or rsync. Then that
// tool's own -P stays (a port of 1 to 5 digits, or rsync's bare -P with a source and a destination after it; the case #2019 was about) and everything else is still cut.
// Lines are read apart (a newline not after a backslash resets everything, except that a flag waiting for its value reads on), and
// every other -N / -P on the line is cut. A flag-looking word inside a quoted comment (-C "ci -Prod") is cut too: it cannot be
// told from a stray quote hiding a real flag.
type Cut = [number, number]
// the word after a separator: scp, sftp or rsync, with an optional sudo and a path in front (no flag, quote or bracket in what it skips)
const PORT_TOOL = /\s*(?:sudo\s+)?(?:(?!-)[^\s"'`$(){};|&\\]*\/)?(scp|sftp|rsync)(?=\s|$)/y
// scp and sftp take a port after -P
const PORT_VALUE = /[ \t]*\d{1,5}(?=\s|$)/y
// rsync's -P takes no value: the plain word after it is the source, but only where a destination (another word, no flag and no bracket or comment) follows
const RSYNC_SOURCE = /[ \t]+(?!-)[^\s;|&"'`(){}[\]<>\\\u201c\u201d\u2018\u2019]+[ \t]+["']?[\p{L}\p{N}_./~$@*:]/uy
const at = (re: RegExp, s: string, i: number) => {
  re.lastIndex = i
  return re.exec(s)
}
const WS = /\s/
const wordStart = (c: string | undefined) => c === undefined || WS.test(c) || c === '='
// the character after a closing \" in JSON-escaped text: a space, the end, or punctuation that follows a value
const jsonQuoteEnd = (s: string, k: number) =>
  s[k] === '\\' && s[k + 1] === '"' && /^[\s,}\]:")|&;]?$/.test(s[k + 2] ?? '')
// What the closer searches learned on this line, per kind: a search that found nothing from `none` on, and the last closer found
// (`k`) with the start (`from`) it was found from. A later search that starts at or after `from` and not after `k` has the same
// answer, so a crafted line cannot make every flag read to its far end again and stay linear.
type Seen = { none: number; from: number; k: number }
const seen: Record<'dq' | 'sq' | 'json', Seen> = {
  dq: { none: Number.POSITIVE_INFINITY, from: 0, k: -1 },
  sq: { none: Number.POSITIVE_INFINITY, from: 0, k: -1 },
  json: { none: Number.POSITIVE_INFINITY, from: 0, k: -1 },
}
function resetSeen(): void {
  for (const v of Object.values(seen)) {
    v.none = Number.POSITIVE_INFINITY
    v.k = -1
  }
}
/** Runs `find` from `at` unless an earlier search on this line already knows the answer. */
function cached(kind: 'dq' | 'sq' | 'json', at: number, find: () => number): number {
  const v = seen[kind]
  if (at >= v.none) return -1
  if (v.k >= 0 && at >= v.from && at <= v.k) return v.k
  const k = find()
  if (k < 0) v.none = at
  else {
    v.from = at
    v.k = k
  }
  return k
}
function closeJson(s: string, from: number): number {
  return cached('json', from, () => {
    for (let k = s.indexOf('\\"', from); k >= 0; k = s.indexOf('\\"', k + 1)) if (jsonQuoteEnd(s, k)) return k
    return -1
  })
}
function closeQuote(s: string, at: number, q: string): number {
  return cached(q === "'" ? 'sq' : 'dq', at + 1, () => {
    if (q === "'") return s.indexOf("'", at + 1)
    for (let k = at + 1; k < s.length; k++) {
      if (s[k] === '\\') k++
      else if (s[k] === '"') return k
    }
    return -1
  })
}
/** Where the value after -N / -P at `j` ends: [cut it up to here, or -1 for an empty value; where scanning goes on]. */
function sshValue(s: string, j: number): [number, number] {
  const n = s.length
  if (s.startsWith('[redacted]', j)) return [-1, j + 10]
  if (s[j] === '\\' && s[j + 1] === '"') {
    const k = closeJson(s, j + 2)
    if (k < 0) return [n, n]
    return k === j + 2 ? [-1, k + 2] : [k + 2, k + 2]
  }
  if (s[j] === '"' || s[j] === "'") {
    const k = closeQuote(s, j, s[j] as string)
    if (k < 0) return [n, n]
    return k === j + 1 ? [-1, k + 1] : [k + 1, k + 1]
  }
  let k = j
  while (k < n && !WS.test(s[k] as string) && s[k] !== '"' && s[k] !== "'") {
    if (s[k] === '\\') {
      if (jsonQuoteEnd(s, k)) break
      k++
    }
    k++
  }
  return [Math.min(k, n), Math.min(k, n)]
}
/** The end (exclusive) of a quoted span that opens at `i`, or -1 when it is not certain: it must open at the start of a word, close on this line, and be followed by a space, the end or closing punctuation. */
function quoteSpan(s: string, i: number): number {
  if (!wordStart(s[i - 1])) return -1
  if (s[i] === '\\' && s[i + 1] === '"') {
    const k = closeJson(s, i + 2)
    return k < 0 ? -1 : k + 2
  }
  const k = closeQuote(s, i, s[i] as string)
  return k >= 0 && /^[\s;|&)}\],:]?$/.test(s[k + 1] ?? '') ? k + 1 : -1
}
/**
 * Whether every quote on the line, from its first ssh-keygen on, pairs up for certain. One stray quote (an apostrophe in a word, an
 * unclosed quote, a closer of a quote opened before the command) could pair with a later one and hide a flag between them, so on such
 * a line no quoted text is skipped and no separator is trusted: every flag is cut.
 */
function quotesCertain(s: string, from: number): boolean {
  for (let k = from; k < s.length; k++) {
    const c = s[k]
    if (c === '\\' && s[k + 1] !== '"') k++
    else if (c === '"' || c === "'" || c === '\\') {
      const end = quoteSpan(s, k)
      if (end < 0) return false
      k = end - 1
    }
  }
  return true
}
/**
 * Records the value ranges to cut, from just after the line's first ssh-keygen to its end. Where the next command looks like scp, sftp or
 * rsync, only that tool's own -P is left alone; reading never stops there, because the separator or the tool may be part of a comment, a
 * quote or a sentence, and `$KG -N pw` or another tool's -P may follow.
 */
function sshCuts(s: string, start: number, cuts: Cut[], certain: boolean): void {
  const n = s.length
  let i = start
  let depth = 0 // open $( )
  let tick = false // inside backticks
  let quoted = 0 // the end of the certain quoted span being read
  let tool = '' // the scp, sftp or rsync being read
  while (i < n) {
    const c = s[i] as string
    const prev = s[i - 1]
    // any separator ends the tool, quoted or not; so does rsync's first word that is no flag
    const sep = c === '\\' ? s[i + 1] : c
    if (sep === ';' || sep === '|' || sep === '&' || sep === '\n') tool = ''
    // so do an escape, a substitution or another ssh-keygen inside its arguments, and a character no plain rsync flag has
    else if (c === '\\' || c === '(' || c === '`' || (c === 's' && s.startsWith('ssh-keygen', i))) tool = ''
    else if (tool === 'rsync' && (WS.test(prev as string) ? c !== '-' && !WS.test(c) : !/[\w=.,/:@%+~\s-]/.test(c)))
      tool = ''
    if (c === '\\' && s[i + 1] !== '"') {
      i += 2
      continue
    }
    if (c === '"' || c === "'" || c === '\\') {
      // a certain quoted span only keeps a separator inside it from ending the command; a flag inside it is cut like any other
      const end = certain ? quoteSpan(s, i) : -1
      if (end > 0) quoted = end
      i += c === '\\' ? 2 : 1
      continue
    }
    if (i < quoted) {
      // inside a quoted span: only a flag counts
      if (!(c === '-' && (s[i + 1] === 'N' || s[i + 1] === 'P') && prev !== undefined && WS.test(prev))) {
        i++
        continue
      }
    }
    if (c === '`') tick = !tick
    else if (c === '(' || c === '{') depth++
    else if ((c === ')' || c === '}') && depth > 0) depth--
    else if (c === '-' && (s[i + 1] === 'N' || s[i + 1] === 'P') && prev !== undefined && WS.test(prev)) {
      if (s[i + 1] === 'P' && tool !== '' && at(tool === 'rsync' ? RSYNC_SOURCE : PORT_VALUE, s, i + 2)) {
        i += 2
        continue
      }
      tool = '' // a flag that is not the tool's own: this may still be ssh-keygen's text
      let j = i + 2
      while (j < n && WS.test(s[j] as string)) j++
      if (j < n) {
        const [cutTo, next] = sshValue(s, j)
        if (cutTo > j) cuts.push([j, cutTo])
        // read on from the value's own start, not its end: a quote that paired wrongly may have swallowed a flag, and that one is cut too
        i = next > j && cutTo > j ? j : Math.max(next, i + 2)
        continue
      }
    } else if (certain && depth === 0 && !tick && i >= quoted && (c === ';' || c === '|' || c === '&')) {
      const len = c !== ';' && s[i + 1] === c ? 2 : 1
      const next = c !== '&' || len === 2 ? at(PORT_TOOL, s, i + len) : null
      if (next) {
        tool = next[1] as string
        i += len + next[0].length
        continue
      }
    }
    i++
  }
}
function sshLine(s: string): string {
  const first = s.search(/\bssh-keygen\b/)
  if (first < 0) return s
  const cuts: Cut[] = []
  resetSeen()
  const certain = quotesCertain(s, first)
  sshCuts(s, first + 'ssh-keygen'.length, cuts, certain)
  let out = ''
  let pos = 0
  for (const [x, y] of cuts.sort((p, q) => p[0] - q[0])) {
    if (y <= pos) continue // inside a cut already made
    out += `${s.slice(pos, Math.max(x, pos))}[redacted]`
    pos = y
  }
  return out + s.slice(pos)
}
function redactSshKeygen(t: string): string {
  if (!t.includes('ssh-keygen')) return t
  const lines = t.split(/((?<!\\)\n)/) // lines at even places, their newlines at odd ones
  const out: string[] = []
  for (let k = 0; k < lines.length; k += 2) {
    let line = lines[k] as string
    // a flag at the end of a line takes the value on a later one (blank lines between are skipped), and a line that starts with the flag
    // follows an ssh-keygen line (the old rule's \s before -N was that newline): read the lines as one. Only the newest piece is tested.
    const keygen = /\bssh-keygen\b/.test(line)
    let waiting = /(?:^|\s)-[NP]\s*$/.test(line)
    while (keygen && k + 2 < lines.length && (waiting || /^-[NP]/.test(lines[k + 2] as string))) {
      const piece = lines[k + 2] as string
      waiting = /(?:^|\s)-[NP]\s*$/.test(piece) || (waiting && /^\s*$/.test(piece))
      line += `${lines[k + 1]}${piece}`
      k += 2
    }
    out.push(sshLine(line), (lines[k + 1] as string | undefined) ?? '')
  }
  return out.join('')
}

export function redact(text: string, o: RedactOptions = {}): string {
  const t = scrubHomes(redactLinkCodes(text), o)
  return (
    redactUserFlags(awsPairs(t))
      // a password in a URL (scheme://user:password@host): the user and the host stay, so the report still says where. The user
      // may be empty (redis://:pw@host); the password may hold an @ ? or # (it runs to the last @ before the path). Digits right after
      // the colon are a port, and skipped, only when a path, the end or a query with an = before the @ follows (host:3000?email=a@b)
      .replace(
        /((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]*:)(?!\d+(?:[/\s]|$|[?#][^\s/@]*=))[^\s/]+@/gi,
        '$1[redacted]@',
      )
      // a secret in a query string (?key=..&x=1): the name and the rest of the query stay. Before the generic rule below, which
      // would run on to the next space and eat the following parameters and the fragment.
      .replace(new RegExp(`([?&]${QUERY_SECRET_NAME}=)(?!\\[redacted\\])[^&#\\s"']+`, 'gi'), '$1[redacted]')
      // --password / --pass / --token with a space or = before the value (quoted values may hold spaces)
      .replace(
        /(--(?:password|passphrase|pass|token)(?:=|\s+))(?!\[redacted\])(?:"[^"\n]*"|'[^'\n]*'|(?:-(?![-A-Za-z](?:\s|$))|[^\s"'-])[^\s"']*)/gi,
        '$1[redacted]',
      )
      // ssh-keygen -N <new passphrase> and -P <old passphrase> (an empty one is no secret): see redactSshKeygen
      .replace(/[\s\S]+/, (all) => redactSshKeygen(all))
      // auth headers first, scheme and credential together, so the generic rule below cannot eat only the scheme
      .replace(/(TalosBridge\s+)[^\s,;"']+/gi, '$1[redacted]')
      .replace(/(Bearer\s+)[^\s,;"']+/gi, '$1[redacted]')
      // the public key line `doctor` prints (BRIDGE_PUBKEY_FORCE=1 is a switch, not a secret)
      .replace(/(BRIDGE_PUBKEY\s*[=:]\s*)[A-Za-z0-9_+/-]{20,}={0,2}/g, '$1[redacted]')
      // Authorization with ANY scheme word (Basic, Token, Digest, Zapier-Key...): the credential follows the scheme, to the end
      // of the header value (Digest's is a list of quoted pairs)
      .replace(/(authorization["']?\s*[:=]\s*["']?[A-Za-z][\w-]*\s+)(?!\[redacted\])[^\n]+/gi, '$1[redacted]')
      // a Cookie header holds many secrets (`a=1; b=2`): the whole value goes, not only the first pair. A quoted value (the JSON
      // form) goes to its matching quote; an unquoted one to the end of the line, quoted pairs inside it included (sid="x"); an
      // unbalanced quote ends it (the quote that closes the header in a curl -H "Cookie: ...")
      .replace(
        /((?:set-)?cookie["']?\s*:\s*)(?!\[redacted\])(?:"[^"\n]*"|'[^'\n]*'|(?:[^\n"']|"[^"\n]*"|'[^'\n]*'|["'](?!\s|$))+)/gim,
        '$1[redacted]',
      )
      // a quoted secret value may hold spaces ("correct horse battery staple"): everything between the quotes goes
      .replace(
        new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(["'])(?!\\[redacted\\])(?:(?!\\2)[^\\n])*(?:\\2|$)`, 'gim'),
        '$1$2[redacted]$2',
      )
      // an unquoted password runs to the end of its line (PASSWORD=correct horse battery staple)
      .replace(
        /((?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,256}(?:passw(?:or)?d|passphrase)[A-Za-z0-9_.-]{0,256}\s*[:=]\s*)(?!["'\s])(?!\[redacted\])[^\n]+/gi,
        '$1[redacted]',
      )
      // any other assignment whose name contains a secret word: BOT_TOKEN=, client_secret=, "access_token":, x-api-key:
      .replace(new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*["']?)(?!\\[redacted\\])[^\\s"',}]+`, 'gi'), '$1[redacted]')
      // a setup link: the code lives in the fragment
      .replace(/(\/enroll#)\S+/g, '$1[redacted]')
      // webhook addresses whose path is the secret (signed-URL query values are the query rule above)
      .replace(/(hooks\.slack\.com\/(?:services|workflows|triggers)\/)\S+/gi, '$1[redacted]')
      .replace(/(discord(?:app)?\.com\/api\/webhooks\/)\S+/gi, '$1[redacted]')
      .replace(/(hooks\.zapier\.com\/hooks\/(?:catch|standard)\/)\S+/gi, '$1[redacted]')
      // a linked agent's inbox address: the connection id in its path is the capability to send to it
      .replace(/(\/hook\/peer\/)\S+/gi, '$1[redacted]')
      .replace(/(?<![A-Za-z0-9_])cn_[0-9A-Za-z]{22}(?![0-9A-Za-z])/g, (m) => (o.log ? m : 'cn_[redacted]'))
      // a numeric id, a colon and a long token
      .replace(/(?<!\d)\d{6,}:[A-Za-z0-9_-]{30,}/g, '[redacted]')
      // a provider API key by its own prefix, however short (a truncated or example key is still one): `sk-ant-` and 8 or more key
      // characters. Not inside a word (task-ant-...), but after `_`, `/` or any other mark (KEY_sk-ant-..., a path segment): that
      // only hides more.
      .replace(/(?<![A-Za-z0-9-])sk-ant-[A-Za-z0-9_-]{8,}/g, '[redacted]')
      // other well-known prefixed tokens, however short: GitLab glpat-, GitHub ghp_/gho_/ghu_/ghs_/ghr_ and github_pat_, Slack
      // xox[bpas]-, Google AIza. Not inside a word. (A bare AWS secret key with no key id on its line is cut by the
      // slash-base64 rule below when it stands alone; git shas have no slash and are not touched.)
      // glpat- and github_pat_ cannot start an ordinary word, so they are cut anywhere (after a JSON-escaped \n, a %3D, a version
      // letter); the others may sit inside a word, and are cut after a non-alphanumeric or after a \n \r \t or %XX escape.
      .replace(/(?:glpat-[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,})/g, '[redacted]')
      .replace(
        /(?:(?<![A-Za-z0-9])|(?<=\\[nrt])|(?<=%[0-9A-Fa-f]{2}))(?:gh[pousr]_[A-Za-z0-9]{8,}|xox[bpas]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{8,})/g,
        '[redacted]',
      )
      // a Slack token (bot, app, user, refresh, legacy) by its own prefix, however short (#1812): the bridge keeps a bot token that
      // lets the agent answer as the bot, so no log line, report or tail may ever carry one
      .replace(/xox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted]')
      // a bare base64 secret with a slash in it: cut whole unless it reads as a path (the rule below would leave its short ends)
      .replace(SLASH_BASE64_ESC, (m) => (o.log || o.withoutBase64Slash ? m : slashBase64(m)))
      // anything that looks like a key or token: 32+ URL-safe or base64 characters in a row (a slash ends the run, so a path or an address is safe here; a bare base64 value with a slash is cut above)
      .replace(/[A-Za-z0-9_+-]{32,}={0,2}/g, (m) => (o.log ? m : '[redacted]'))
      // the value of a pair whose name an earlier rule already hid (an AWS secret written as secret=value or secret:value)
      .replace(/(\[redacted\][ \t]*[:=][ \t]*)(?!\[redacted\])[^\s,;"']+/g, '$1[redacted]')
  )
}
