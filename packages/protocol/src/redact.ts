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
  if (!m.includes('/')) return m // the run rule below takes a run with no slash
  const core = m.replace(/=+$/, '')
  if (!/[A-Z]/.test(core) || !/[a-z]/.test(core) || !/[0-9]/.test(core)) return m
  return core.split('/').every(plainSegment) ? m : '[redacted]'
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
      // ssh-keygen -N <new passphrase> and -P <old passphrase> (an empty one is no secret). Twice: one match per ssh-keygen,
      // and `ssh-keygen -p` carries both; the second pass skips the value already cut and reaches the other.
      .replace(
        /(\bssh-keygen\b[^\n]{0,200}?\s-[NP]\s*)(?!\[redacted\])(?:"[^"\n]+"|'[^'\n]+'|[^\s"']+)/g,
        '$1[redacted]',
      )
      .replace(
        /(\bssh-keygen\b[^\n]{0,200}?\s-[NP]\s*)(?!\[redacted\])(?:"[^"\n]+"|'[^'\n]+'|[^\s"']+)/g,
        '$1[redacted]',
      )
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
      .replace(SLASH_BASE64, (m) => (o.log || o.withoutBase64Slash ? m : slashBase64(m)))
      // anything that looks like a key or token: 32+ URL-safe or base64 characters in a row (a slash ends the run, so a path or an address is safe here; a bare base64 value with a slash is cut above)
      .replace(/[A-Za-z0-9_+-]{32,}={0,2}/g, (m) => (o.log ? m : '[redacted]'))
      // the value of a pair whose name an earlier rule already hid (an AWS secret written as secret=value or secret:value)
      .replace(/(\[redacted\][ \t]*[:=][ \t]*)(?!\[redacted\])[^\s,;"']+/g, '$1[redacted]')
  )
}
