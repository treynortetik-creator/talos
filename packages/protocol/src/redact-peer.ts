// Redaction for a message to a linked agent (peer_send): the shared `redact` rules, exactly as they are, then a small set of
// give-backs for text that only looked secret-shaped, and a plain list of what is still cut (line and kind, never the text).
// Cuts that touch are merged into one first, so a long cut run is one entry. Merging only ever cuts more.
//
// The rules of `redact` are not touched here. The cut spans are found by laying the output against the input: the pieces of
// text between the `[redacted]` marks are the original text, so what lies between two pieces is what the pass cut. A span goes
// back only when its WHOLE text is one narrow form (a git sha, a path, a word after "token" ...) and none of the blocking
// contexts below holds. Anything in doubt stays cut: an over-cut costs a rephrase, a leak costs a secret.
import { type RedactOptions, redact, scrubHomes } from './redact.ts'

export type PeerCut = {
  /** 1-based line in the message; 0 when the pass could not be laid against the text. */
  line: number
  /** A plain-words kind: token, password, API key, long base64 ... Never the cut text. */
  kind: string
}

export type PeerRedaction = { text: string; cuts: PeerCut[]; given: number }

/** A cut region: `first` is the first cut inside it, `piece` the index of the output piece that follows it. */
type Span = { start: number; end: number; marks: number; piece: number; first: { start: number; end: number } }

const MARK = '[redacted]'
const B64 = '[A-Za-z0-9+/=_-]'
const SECRET_WORDS =
  /token|secret|passw|passphrase|cookie|credential|creds?\b|api[_ -]?key|\bkeys?\b|auth|bearer|signing|hmac|private|signature|\bsig\b|pwd|session|\bsid\b|webhook|cert|keystore/i

/**
 * Lay the redacted text against the original: where each cut was. Null when it does not line up, or when it lines up in more
 * than one way (a piece that could sit in two places): then nothing is given back, because a wrong guess would show secret text.
 */
function align(a: string, o: string): { spans: Span[]; pieces: string[] } | null {
  const pieces = o.split(MARK)
  const marks = pieces.length - 1
  if (!a.startsWith(pieces[0] as string)) return null
  const start = (pieces[0] as string).length
  // groups of marks with nothing between them are one cut; `j` is the piece that follows the group
  const groups: { i: number; j: number }[] = []
  for (let i = 1; i <= marks; ) {
    let j = i
    while (j < marks && pieces[j] === '') j++
    groups.push({ i, j })
    i = j + 1
  }
  // where the piece after group g may sit, given the cut starts at `pos`. A rule may add a character that was not in the text (a
  // closing quote it supplies) at the start of that piece: `d` is how many of those are left off, and it is a cost.
  type Spot = { at: number; end: number; d: number }
  const where = (g: number, pos: number): Spot[] => {
    const whole = pieces[(groups[g] as { j: number }).j] as string
    const last = g === groups.length - 1
    const found: Spot[] = []
    for (let d = 0; d <= 2 && d <= whole.length; d++) {
      const q = whole.slice(d)
      if (last) {
        const at = a.length - q.length
        if (a.endsWith(q) && at > pos) found.push({ at, end: a.length, d })
      } else if (q.length > 0) {
        for (let at = a.indexOf(q, pos + 1); at >= 0; at = a.indexOf(q, at + 1))
          found.push({ at, end: at + q.length, d })
      }
    }
    return found
  }
  // the cheapest way the whole output lays against the input, and how many ways reach that cost (2 means "more than one"); a
  // work limit counts as unsure
  type Best = { cost: number; n: number }
  const memo = new Map<number, Best>()
  let work = 0
  const best = (g: number, pos: number): Best => {
    if (g === groups.length) return { cost: 0, n: 1 }
    const key = g * (a.length + 1) + pos
    const hit = memo.get(key)
    if (hit) return hit
    if (++work > 200_000) return { cost: 0, n: 2 }
    let r: Best = { cost: Number.POSITIVE_INFINITY, n: 0 }
    for (const w of where(g, pos)) {
      const sub = best(g + 1, w.end)
      if (sub.n === 0) continue
      const cost = sub.cost + w.d
      if (cost < r.cost) r = { cost, n: sub.n }
      else if (cost === r.cost) r = { cost, n: Math.min(2, r.n + sub.n) }
    }
    memo.set(key, r)
    return r
  }
  if (best(0, start).n !== 1) return null
  const spans: Span[] = []
  let pos = start
  for (let g = 0; g < groups.length; g++) {
    const grp = groups[g] as { i: number; j: number }
    const want = best(g, pos).cost
    const w = where(g, pos).find((x) => {
      const sub = best(g + 1, x.end)
      return sub.n > 0 && sub.cost + x.d === want
    }) as Spot
    spans.push({ start: pos, end: w.at, marks: grp.j - grp.i + 1, piece: grp.j, first: { start: pos, end: w.at } })
    pos = w.end
  }
  return { spans, pieces }
}

// What may sit between two cuts for them to be one: separators, or a run of base64 characters with no space in it.
const SEPARATORS = /^[\s/+=\-_.,:;]*$/
const B64_ONLY = new RegExp(`^${B64}*$`)
/** Cuts that touch, or have only a gap like that between them, become one cut over the whole region. It only ever cuts more. */
function mergeSpans(a: string, spans: Span[]): Span[] {
  const out: Span[] = []
  for (const s of spans) {
    const p = out[out.length - 1]
    const gap = p ? a.slice(p.end, s.start) : ''
    if (p && (SEPARATORS.test(gap) || (!/\s/.test(gap) && B64_ONLY.test(gap)))) {
      p.end = s.end
      p.marks += s.marks
      p.piece = s.piece
    } else out.push({ ...s })
  }
  return out
}

type Ctx = {
  a: string
  lineStarts: number[]
  fence: boolean[]
}

function ctxOf(a: string): Ctx {
  const lineStarts = [0]
  for (let i = 0; i < a.length; i++) if (a[i] === '\n') lineStarts.push(i + 1)
  const fence: boolean[] = []
  let open = false
  for (let k = 0; k < lineStarts.length; k++) {
    const text = a.slice(lineStarts[k], (lineStarts[k + 1] ?? a.length + 1) - 1)
    if (/^\s*(?:```|~~~)/.test(text)) {
      open = !open
      fence.push(true)
    } else fence.push(open)
  }
  return { a, lineStarts, fence }
}

const lineIndex = (c: Ctx, pos: number): number => {
  let lo = 0
  let hi = c.lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if ((c.lineStarts[mid] as number) <= pos) lo = mid
    else hi = mid - 1
  }
  return lo
}
const lineText = (c: Ctx, k: number): string =>
  k < 0 || k >= c.lineStarts.length ? '' : c.a.slice(c.lineStarts[k], (c.lineStarts[k + 1] ?? c.a.length + 1) - 1)

type Opts = { quotesOk?: boolean; codeOk?: boolean; skipAssign?: boolean }

/** Another cut with only whitespace or punctuation between it and this one. */
function nextToCut(c: Ctx, spans: Span[], n: number): boolean {
  const s = spans[n] as Span
  const gapOnly = /^[\s\p{P}\p{S}]*$/u
  const prev = spans[n - 1]
  const next = spans[n + 1]
  return !!(
    (prev && gapOnly.test(c.a.slice(prev.end, s.start))) ||
    (next && gapOnly.test(c.a.slice(s.end, next.start)))
  )
}

/** Why a span may not come back, or null. */
function blocked(c: Ctx, spans: Span[], n: number, o: Opts = {}): string | null {
  const s = spans[n] as Span
  const a = c.a
  const k = lineIndex(c, s.start)
  const line = lineText(c, k)
  const col = s.start - (c.lineStarts[k] as number)
  const before = line.slice(0, col)
  const after = a.slice(s.end)
  if (nextToCut(c, spans, n)) return 'next to a cut'
  // a cut right after `scheme://user:` is the password of a link, whatever its shape
  if (/:\/\/[^\s/@]*:$/.test(before)) return 'password in a link'
  if (!o.codeOk && (c.fence[k] || /^(?: {4,}|\t)\S/.test(line))) return 'code'
  if (!o.quotesOk) {
    const quotes = (before.match(/["'`]/g) ?? []).length - (before.match(/(?<=\w)'(?=\w)/g) ?? []).length
    if (quotes % 2 === 1 || /["'`]$/.test(before) || /^["'`]/.test(after)) return 'quotes'
  }
  if (!o.skipAssign && (/=/.test(line) || /[\w\])"'`-]\s*:(?!\/\/)/.test(line))) return 'assignment'
  if (/\b(?:authorization|bearer|cookie|set-cookie|x-api-key|api-key)\b/i.test(line)) return 'header'
  if (/(?:^|\s)-{1,2}[A-Za-z][\w-]*\s+$/.test(before)) return 'flag value'
  // base64: touching a base64 character, after a long run, under a base64 line, or with a long run elsewhere on the line
  if (new RegExp(`${B64}$`).test(before) || new RegExp(`^${B64}`).test(after)) return 'base64'
  const run = /(\S+)\s*$/.exec(a.slice(0, s.start))?.[1] ?? ''
  if (run.length >= 24 && new RegExp(`^${B64}+$`).test(run)) return 'base64'
  for (const d of [1, 2]) if (new RegExp(`^\\s*${B64}{32,}\\s*$`).test(lineText(c, k - d))) return 'base64'
  const other = before + ' ' + after.split('\n')[0]
  if (new RegExp(`${B64}{40,}`).test(other)) return 'base64'
  return null
}

const SHA = /^[0-9a-f]{40}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA_CONTEXT = /\b(?:commit|sha|merged|cherry-picked|revert|reverted)[ \t]+$/i
// never a bare "id": that word comes before many kinds of key
const UUID_CONTEXT = /\b(?:thread|job|card)[ \t]+$/i
// the front of a lookup of a variable from the environment: the name it looks up is not cut, only the call is
const ENV_HEADS = new Set(['os.environ.get(', 'os.getenv(', 'os.environ[', 'process.env.', 'ENV['])

/** The name of the give-back that applies to this span, or null. */
function giveBack(c: Ctx, spans: Span[], n: number): string | null {
  const s = spans[n] as Span
  const t = c.a.slice(s.start, s.end)
  if (!t) return null
  const k = lineIndex(c, s.start)
  const before = lineText(c, k).slice(0, s.start - (c.lineStarts[k] as number))

  if (ENV_HEADS.has(t)) {
    if (nextToCut(c, spans, n) || /[\w.-]$/.test(before)) return null
    return 'env lookup'
  }
  const form = SHA.test(t) ? 'sha' : UUID.test(t) ? 'id' : null
  if (!form) return null
  if (blocked(c, spans, n)) return null
  if (form === 'sha' && !SHA_CONTEXT.test(before)) return null
  if (form === 'id' && !UUID_CONTEXT.test(before)) return null
  // a hash or an id near a secret-sounding word, on this line or just above, may be one
  for (let d = 0; d <= 3; d++) if (SECRET_WORDS.test(lineText(c, k - d))) return null
  return form
}

/** A plain-words kind for a cut, from the text and its line. It describes; it decides nothing. */
function kindOf(c: Ctx, s: Span, whole = true): string {
  const t = whole ? c.a.slice(s.start, s.end) : c.a.slice(s.first.start, s.first.end)
  const line = lineText(c, lineIndex(c, s.start))
  if (/talos-link:/i.test(line) && /^[^\s]+$/.test(t)) return 'link code'
  if (/^(?:xox|sk-|gh[pousr]_|github_pat_|glpat-|AIza|AKIA|ASIA)/.test(t)) return 'API key'
  if (/\bcookie\b/i.test(line)) return 'cookie'
  if (/\b(?:bearer|authorization)\b/i.test(line)) return 'auth header'
  if (new RegExp(`^${B64}{32,}$`).test(t) && !SECRET_WORDS.test(line)) return 'long base64'
  if (/passw|passphrase/i.test(line)) return 'password'
  if (/token/i.test(line)) return 'token'
  if (/secret|credential/i.test(line)) return 'secret'
  if (/key/i.test(line)) return 'key'
  if (/:\/\/[^\s/]*:/.test(line)) return 'password in a link'
  return whole ? kindOf(c, s, false) : 'secret-looking text'
}

const marksIn = (s: string) => s.split(MARK).length - 1

/**
 * The text for a linked agent: `redact`'s output with the narrow give-backs put back, and the cuts that remain (line and kind).
 * `pass` is the shared redact (a parameter so a test can stand in for it); it is not changed here.
 */
export function redactForPeer(
  text: string,
  o: RedactOptions = {},
  pass: (t: string, o: RedactOptions) => string = redact,
): PeerRedaction {
  const a = scrubHomes(text, o)
  const out = pass(a, { log: o.log })
  const lay = a.includes(MARK) ? null : align(a, out)
  if (!lay) {
    const n = out === a ? 0 : Math.max(marksIn(out) - marksIn(a), 1)
    return { text: out, cuts: Array.from({ length: n }, () => ({ line: 0, kind: 'secret-looking text' })), given: 0 }
  }
  const c = ctxOf(a)
  lay.spans = mergeSpans(a, lay.spans)
  const cuts: PeerCut[] = []
  let given = 0
  let res = lay.pieces[0] as string
  for (const [n, s] of lay.spans.entries()) {
    if (giveBack(c, lay.spans, n)) {
      res += a.slice(s.start, s.end)
      given++
    } else {
      res += MARK
      cuts.push({ line: lineIndex(c, s.start) + 1, kind: kindOf(c, s) })
    }
    res += lay.pieces[s.piece] ?? ''
  }
  return { text: res, cuts, given }
}

/** The sentence the sender gets: what was cut, where, and what to do. The cut text is never in it. */
export function describePeerCuts(cuts: readonly PeerCut[]): string {
  if (cuts.length === 0) return ''
  // one entry per line and kind, with a count when a line was cut in several places (a long base64 line often is)
  const groups = new Map<string, { cut: PeerCut; n: number }>()
  for (const x of cuts) {
    const key = `${x.line}:${x.kind}`
    const g = groups.get(key)
    if (g) g.n++
    else groups.set(key, { cut: x, n: 1 })
  }
  const all = [...groups.values()]
  const shown = all
    .slice(0, 8)
    .map(
      ({ cut, n }) =>
        `${cut.line > 0 ? `line ${cut.line} (${cut.kind}` : `(${cut.kind}`}${n > 1 ? `, ${n} places` : ''})`,
    )
    .join(', ')
  const more = all.length > 8 ? ` and ${all.length - 8} more` : ''
  const header = cuts.some((x) => x.kind === 'auth header')
    ? ' An Authorization header is always cut, even with a placeholder in it: describe it in words instead of pasting it.'
    : ''
  return `${cuts.length} item${cuts.length === 1 ? '' : 's'} redacted: ${shown}${more}. Rephrase without them if they aren't secrets, or send them another way.${header}`
}
