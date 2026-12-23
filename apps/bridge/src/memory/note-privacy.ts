// The kit's note-privacy rule (kit/hooks/_talos_noteprivacy.py), ported line for line: the decision the kit's name-index builder makes for
// one note (kit/scripts/wiki-gazetteer.py: status superseded/archived, archived or confidential true, an extra-sensitive privacy line, and
// any block the rule cannot judge). It is the kit's LINE READER, the path the kit takes without PyYAML, which the kit's own tests hold equal to the
// PyYAML path over their corpora. test/memory-privacy-parity.test.ts runs the kit's builder and this over the same notes (the kit's corpora
// of ordinary notes and every fx2047 case) and requires the same notes in, the same out.
const NO = new Set(['', 'false', 'no', 'off', '0', 'null', '~', 'none'])
const PRIVATE_KEYS = ['confidential', 'archived']
const WATCHED = ['confidential', 'archived', 'status']
const PRIVATE_STATUS = ['superseded', 'archived']
export const READ_LIMIT = 65536

const KEYLINE = /^([\p{L}\p{N}_][\p{L}\p{N}_-]*)[ \t]*:[ \t]*(.*?)[ \t\r]*$/u
const TOPKEY = /^([^\s#\-?:!&*'"[\]{}|>%@`,][^:]*?)[ \t]*:(.*)$/u
const ANYKEY = /^[ \t]*(?:-[ \t]+)*["']?([^:"'\n]+?)["']?[ \t]*:(.*)$/u
const FLOWPAIR = /[{,[][ \t]*["']?([^:,{}[\]"']+?)["']?[ \t]*:(?=[ \t]*([^,}\]]*))/gu
const MERGE_WORDS = /confidential|archived|superseded|status/i
const NOT_PLAIN = /^[-?:,[\]{}#&*!|>'"%@`]|: |:$| #/

class Unreadable {}
class Stamp {}
const UNREADABLE = new Unreadable()
type Val = string | number | boolean | null | Stamp | Unreadable | Val[]

/** NFKC, case-folded, no format characters (zero width, soft hyphen, BOM), trimmed. */
const fold = (s: string): string =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .replace(/\p{Cf}/gu, '')
    .trim()
/** `s` without the characters of `set` at both ends: an index loop, so a long run of them costs a pass, not a pass per character. */
function trimSet(s: string, set: string): string {
  let a = 0
  let b = s.length
  while (a < b && set.includes(s[a] as string)) a++
  while (b > a && set.includes(s[b - 1] as string)) b--
  return s.slice(a, b)
}
const nv = (s: string): string => trimSet(fold(s), '"\'').trim()

function statusStarts(v: string, words: string[]): boolean {
  const re = new RegExp(
    `^[^\\p{L}\\p{N}]*(?:${words.map((w) => fold(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}_])`,
    'u',
  )
  return re.test(nv(v))
}

function isTruthy(v: Val | undefined): boolean {
  if (v === null || v === undefined) return false
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v !== 0
  if (typeof v === 'string') return !NO.has(nv(v))
  if (Array.isArray(v)) return v.length > 0
  return true // a value nobody could read, or a date: counts as yes
}

const lstripBom = (s: string) => s.replace(/^\uFEFF+/, '')
const splitLines = (t: string): string[] => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: python's str.splitlines breaks on exactly these
  const parts = t.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/)
  if (parts.length && parts[parts.length - 1] === '') parts.pop()
  return parts
}
const lead = (s: string) => s.length - s.replace(/^[ \t]+/, '').length
const stripComment = (s: string) => s.replace(/[ \t]+#.*$/, '')

function decode16(raw: Buffer, be: boolean, skip: number): string {
  let out = ''
  for (let i = skip; i + 1 < raw.length; i += 2)
    out += String.fromCharCode(
      be ? (raw[i] as number) * 256 + (raw[i + 1] as number) : (raw[i + 1] as number) * 256 + (raw[i] as number),
    )
  return out
}
function decode32(raw: Buffer, be: boolean, skip: number): string {
  let out = ''
  for (let i = skip; i + 3 < raw.length; i += 4) {
    const cp = be ? raw.readUInt32BE(i) : raw.readUInt32LE(i)
    out += cp > 0x10ffff ? '�' : String.fromCodePoint(cp)
  }
  return out
}
const startsWith = (raw: Buffer, ...pre: number[][]) => pre.some((p) => p.every((b, i) => raw[i] === b))

/** Note bytes to text: a BOM picks the codec, and with no BOM NUL bytes in the head say UTF-16 or UTF-32 (the kit's `decode`). */
export function decodeNote(raw: Buffer): string {
  if (startsWith(raw, [0xff, 0xfe, 0, 0])) return lstripBom(decode32(raw, false, 4))
  if (startsWith(raw, [0, 0, 0xfe, 0xff])) return lstripBom(decode32(raw, true, 4))
  if (startsWith(raw, [0xff, 0xfe])) return lstripBom(decode16(raw, false, 2))
  if (startsWith(raw, [0xfe, 0xff])) return lstripBom(decode16(raw, true, 2))
  const head = raw.subarray(0, 400)
  let nuls = 0
  let even = 0
  let odd = 0
  head.forEach((b, i) => {
    if (b === 0) {
      nuls++
      if (i % 2 === 0) even++
      else odd++
    }
  })
  if (head.length && nuls * 4 >= head.length) {
    if (nuls * 8 >= head.length * 5) return lstripBom(decode32(raw, head[0] === 0 && head[1] === 0 && head[2] === 0, 0))
    return lstripBom(decode16(raw, even > odd, 0))
  }
  return lstripBom(raw.toString('utf8'))
}

function scalar(v: string): string {
  v = v.trim()
  if (v[0] === "'" || v[0] === '"') {
    const end = v.indexOf(v[0], 1)
    return end > 0 ? v.slice(1, end) : v.slice(1)
  }
  return stripComment(v).trim()
}

function scanLines(lines: string[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const ln of lines) {
    const m = KEYLINE.exec(ln)
    if (m) {
      const k = m[1] as string
      const v = scalar(m[2] as string)
      if (out.has(k) && isTruthy(out.get(k))) continue
      out.set(k, v)
    }
  }
  return out
}

const BOOL = /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/
const INT = /^[-+]?(?:0b[01_]+|0[0-7_]+|(?:0|[1-9][0-9_]*)|0x[0-9a-fA-F_]+|[1-9][0-9_]*(?::[0-5]?[0-9])+)$/
const FLOAT =
  /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/
const STAMP =
  /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/

function typed(t: string): Val {
  if (t === '~' || t === 'null' || t === 'Null' || t === 'NULL') return null
  if (BOOL.test(t)) return ['yes', 'true', 'on'].includes(t.toLowerCase())
  if (STAMP.test(t)) return new Stamp()
  if (INT.test(t)) {
    let x = t.replaceAll('_', '')
    const sign = x.startsWith('-') ? -1 : 1
    x = x.replace(/^[+-]+/, '')
    let n: number
    if (/^0[xb]/i.test(x)) n = Number.parseInt(x.slice(2), x[1]?.toLowerCase() === 'x' ? 16 : 2)
    else if (x.includes(':')) n = x.split(':').reduce((a, p) => a * 60 + Number.parseInt(p, 10), 0)
    else n = x.length > 1 && x.startsWith('0') ? Number.parseInt(x, 8) : Number.parseInt(x, 10)
    return Number.isNaN(n) ? UNREADABLE : sign * n
  }
  if (FLOAT.test(t)) {
    const x = t.replaceAll('_', '')
    const bare = x.replace(/^[+-]/, '').toLowerCase()
    if (bare === '.inf') return x.startsWith('-') ? -Infinity : Infinity
    if (bare === '.nan') return Number.NaN
    if (x.includes(':')) {
      const sign = x.startsWith('-') ? -1 : 1
      return (
        sign *
        x
          .replace(/^[+-]/, '')
          .split(':')
          .reduce((a, p) => a * 60 + Number.parseFloat(p), 0)
      )
    }
    const n = Number.parseFloat(x)
    return Number.isNaN(n) ? UNREADABLE : n
  }
  return t
}

function flowList(v0: string): Val {
  let v = v0
  if (!v.includes('"') && !v.includes("'")) v = stripComment(v)
  v = v.trim()
  if (!v.endsWith(']')) return UNREADABLE
  const items: string[] = []
  let cur = ''
  let quote = ''
  let depth = 0
  for (const ch of v.slice(1, -1)) {
    if (quote) {
      cur += ch
      if (ch === quote) quote = ''
    } else if ((ch === '"' || ch === "'") && !cur.trim()) {
      quote = ch
      cur += ch
    } else if (ch === '[' || ch === '{') {
      depth++
      cur += ch
    } else if (ch === ']' || ch === '}') {
      depth--
      cur += ch
    } else if (ch === ',' && depth === 0) {
      items.push(cur)
      cur = ''
    } else cur += ch
  }
  if (quote || depth !== 0) return UNREADABLE
  if (cur.trim() || !items.length) items.push(cur)
  const out: Val[] = []
  for (const raw of items) {
    const it = raw.trim()
    if (!it) {
      if (items.length === 1) return []
      continue
    }
    out.push('[{&*!>|'.includes(it[0] as string) || it.includes(': ') || it.endsWith(':') ? UNREADABLE : readInline(it))
  }
  return out
}

function readInline(val: string): Val {
  const v = val.trim()
  if (!v || v.startsWith('#')) return ''
  if (v[0] === '[') return flowList(v)
  if ('>|!&*{'.includes(v[0] as string)) return UNREADABLE
  if (v[0] === '"' || v[0] === "'") {
    const end = v.indexOf(v[0], 1)
    if (end < 0) return UNREADABLE
    const rest = v.slice(end + 1).trim()
    return !rest || rest.startsWith('#') ? v.slice(1, end) : UNREADABLE
  }
  return typed(stripComment(v).trim())
}

function readValue(lines: string[], i: number, val: string): [Val, number] {
  const r = readInline(val)
  if (r !== '' || (val.trim() && !val.trim().startsWith('#'))) return [r, i]
  const ind = lead(lines[i] as string)
  const cont: string[] = []
  let last = i
  for (let j = i + 1; j < lines.length; j++) {
    const ln = lines[j] as string
    if (!ln.trim()) continue
    if (ln.trimStart().startsWith('#')) {
      if (!cont.length) return [UNREADABLE, i]
      for (let k = j + 1; k < lines.length; k++) {
        const nxt = lines[k] as string
        if (!nxt.trim() || nxt.trimStart().startsWith('#')) continue
        if (lead(nxt) > ind) return [UNREADABLE, i]
        break
      }
      break
    }
    if (lead(ln) <= ind) {
      if (!cont.length && /^-([ \t]|$)/.test(ln.trimStart())) return [UNREADABLE, i]
      break
    }
    cont.push(ln.trim())
    last = j
  }
  if (!cont.length) return ['', i]
  if (cont.some((c) => NOT_PLAIN.test(c))) return [UNREADABLE, i]
  return [typed(cont.join(' ')), last]
}

function scanBlock(lines: string[]): { entries: Array<[string, Val]>; bad: boolean } {
  const entries: Array<[string, Val]> = []
  let bad = false
  let tied = false
  let merge = false
  const add = (i: number, key: string, val: string): number => {
    const nk = fold(key)
    let last = i
    if (WATCHED.includes(nk)) {
      const [v, l] = readValue(lines, i, val)
      last = l
      entries.push([nk, v])
    }
    return last
  }
  let i = -1
  while (i + 1 < lines.length) {
    i++
    const ln = lines[i] as string
    if (!ln.trim() || ln.trimStart().startsWith('#')) continue
    // a key inside a flow mapping or list, anywhere on the line (`tags: [confidential: true]`)
    if (ln.includes('{') || ln.includes('['))
      for (const fm of ln.matchAll(FLOWPAIR)) {
        const fk = fold(fm[1] as string)
        if (WATCHED.includes(fk)) entries.push([fk, readInline(fm[2] as string)])
      }
    if (ln[0] === ' ' || ln[0] === '\t' || (tied && /^-([ \t]|$)/.test(ln))) {
      bad = bad || !tied || (merge && MERGE_WORDS.test(ln))
      const m = ANYKEY.exec(ln.trimEnd())
      if (m) add(i, m[1] as string, m[2] as string)
      continue
    }
    const m = TOPKEY.exec(ln.trimEnd())
    if (!m) {
      bad = true
      continue
    }
    const nk = fold(m[1] as string)
    tied = !WATCHED.includes(nk)
    merge = nk === '<<'
    bad = bad || (merge && MERGE_WORDS.test(ln))
    i = add(i, m[1] as string, m[2] as string)
  }
  return { entries, bad }
}

function splitBlock(text: string): { block: string[]; closed: boolean } | null {
  const lines = splitLines(lstripBom(text))
  let i = 0
  while (i < lines.length && !(lines[i] as string).trim()) i++
  if (i >= lines.length || (lines[i] as string).trimEnd() !== '---') return null
  const block: string[] = []
  for (const ln of lines.slice(i + 1)) {
    const t = ln.trimEnd()
    if (t === '---' || t === '...') return { block, closed: true }
    block.push(ln)
  }
  return { block, closed: false }
}

// ---- #2049: a quote that runs over several lines, plain private marks, and a mark right after the header (the kit's `_split_ext`, `extra_marks`, `tail_marks`) ----
// Two jobs, kept apart. The quote tracker (splitExt) only decides where the header ENDS: a `---` or `...` line inside an open quote does not
// end it. The marks (extraMarked) are read from every line that starts in column 0, quote or no quote: a quote never hides a mark.
const MAX_CAND = 20000
const MAX_RUN = 200
const DQ = /[^"\\]*(?:\\.[^"\\]*)*"/y
const SQ = /[^']*(?:''[^']*)*'(?!')/y
const CAND = /["'#[\]{}]/g
const MARKERS = /[ \t]*(?:[-?][ \t]+)*/y
const BSCALAR = /(?:^|[ \t])[|>][-+0-9]{0,2}[ \t]*(?:#.*)?$/
const TAILKEY = /^[^\s#\-?:!&*'"[\]{}|>%@`,][^:]{0,64}:(?:[ \t]|$)/
const SIMPLE = /^[A-Za-z_][\w -]*:[ \t]+(?:"[^"\\\n]*"|'[^'\n]*')[ \t]*$/
const ASCII_KEY = /^[ -~]*$/
const TAGLEAD = /^(?:[!&]\S*[ \t]+)+/
const SPLIT = /[,[\]{}\n]/
const YES_WORDS = new Set(['true', 'yes', 'on', '1'])
const TAG_WORDS = new Set(['private', 'confidential', 'archived', 'superseded'])

// open quote, flow depth, marks seen, undecided
type QState = { q: string; flow: number; cand: number; bad: boolean }

function quoteEnd(q: string, ln: string, from: number): number {
  const re = q === '"' ? DQ : SQ
  re.lastIndex = from
  const m = re.exec(ln)
  return m ? re.lastIndex : -1
}
const markersEnd = (ln: string): number => {
  MARKERS.lastIndex = 0
  const m = MARKERS.exec(ln)
  return m ? m[0].length : 0
}
const isWs = (c: string | undefined) => c === ' ' || c === '\t'

/** Does the quote at c open a quoted value (start of a value, after `key:`, `[`, `{`, a comma in a flow list, a tag or an anchor)? */
function opens(ln: string, c0: number, flow: number, mend: number): boolean {
  let c = c0
  for (let n = 0; n < 4; n++) {
    let k = c - 1
    while (k >= 0 && isWs(ln[k])) k--
    if (k < 0) return true
    const ch = ln[k] as string
    if ('[{'.includes(ch)) return true
    if (ch === ':') return c - 1 > k || flow > 0
    if (ch === ',') return flow > 0
    if ('-?'.includes(ch)) return c - 1 > k && k < mend
    let s = k
    while (s >= 0 && !isWs(ln[s]) && k - s < 64) s--
    if (s < 0 || !'!&'.includes(ln[s + 1] as string) || !isWs(ln[s])) return false
    c = s + 1
  }
  return false
}

const count = (s: string, c: string): number => s.split(c).length - 1

function scanLine(ln: string, st: QState): void {
  let p = 0
  if (!st.q && !ln.includes('#')) {
    if (!ln.includes('"') && !ln.includes("'")) {
      if (/[[\]{}]/.test(ln))
        st.flow = Math.max(0, st.flow + count(ln, '[') + count(ln, '{') - count(ln, ']') - count(ln, '}'))
      return
    }
    if (st.flow === 0 && SIMPLE.test(ln)) return
  }
  if (st.q) {
    const e = quoteEnd(st.q, ln, 0)
    if (e < 0) return
    p = e
    st.q = ''
  }
  const mend = markersEnd(ln)
  for (;;) {
    CAND.lastIndex = p
    const m = CAND.exec(ln)
    if (!m) return
    const c = m.index
    const ch = m[0]
    if (++st.cand > MAX_CAND) {
      st.bad = true
      return
    }
    if (ch === '#') {
      if (c === 0 || isWs(ln[c - 1])) return
      p = c + 1
    } else if (ch === '[' || ch === '{') {
      st.flow++
      p = c + 1
    } else if (ch === ']' || ch === '}') {
      st.flow = Math.max(0, st.flow - 1)
      p = c + 1
    } else if (opens(ln, c, st.flow, mend)) {
      const e = quoteEnd(ch, ln, c + 1)
      if (e < 0) {
        st.q = ch
        return
      }
      p = e
    } else p = c + 1
  }
}

type Ext = {
  shortEnd: number | null
  swallowed: boolean
  lines: string[]
  longEnd: number | null
  bad: boolean
  all: string[]
}

/** Where a quote left open hides a fence line (the kit's `_split_ext`). Quotes only decide where the longer header ends: they never skip or judge a line. */
function splitExt(text: string): Ext | null {
  const lines = splitLines(lstripBom(text))
  let i = 0
  while (i < lines.length && !(lines[i] as string).trim()) i++
  if (i >= lines.length || (lines[i] as string).trimEnd() !== '---') return null
  const st: QState = { q: '', flow: 0, cand: 0, bad: false }
  let bs = -1
  let shortEnd: number | null = null
  let swallowed = false
  let longEnd = lines.length
  for (let k = i + 1; k < lines.length; k++) {
    const ln = lines[k] as string
    if (bs >= 0) {
      if (!ln.trim() || lead(ln) > bs) continue
      bs = -1
    }
    const t = ln.trimEnd()
    if (t === '---' || t === '...') {
      if (shortEnd === null) {
        shortEnd = k
        swallowed = !!st.q
        if (!swallowed) break
      }
      if (!st.q) {
        longEnd = k
        break
      }
    }
    if (!st.q && st.flow && ln[0] !== ' ' && ln[0] !== '\t' && ln !== '') st.flow = 0
    scanLine(ln, st)
    if (!st.q && (ln.includes('|') || ln.includes('>')) && BSCALAR.test(ln)) {
      const me = markersEnd(ln)
      bs = ln[me] === '|' || ln[me] === '>' ? lead(ln) : me
    }
  }
  return {
    shortEnd,
    swallowed,
    lines: swallowed ? lines.slice(i + 1, longEnd) : [],
    longEnd: longEnd < lines.length ? longEnd : null,
    bad: st.bad,
    all: lines,
  }
}

/** `s` without a trailing ` # comment`; with `tagged` a `#word` is kept (it is a tag). */
function cutComment(s: string, tagged: boolean): string {
  let k = s.indexOf('#')
  while (k >= 0) {
    if ((k === 0 || isWs(s[k - 1])) && (!tagged || k + 1 === s.length || isWs(s[k + 1]))) return s.slice(0, k).trimEnd()
    k = s.indexOf('#', k + 1)
  }
  return s.trim()
}

const word = (t: string): string => nv(trimSet(trimSet(trimSet(nv(t), '[]'), '#'), '[]'))
const trimQ = (s: string): string => trimSet(s, ' \t"\'')

/** [key, rest of the line] for a line that starts a top-level `key:` in column 0. */
function keyLine(ln: string): [string, string] | null {
  const c0 = ln[0]
  if (c0 === undefined || '-# \t'.includes(c0)) return null
  const j = ln.slice(0, 80).indexOf(':')
  if (j <= 0) return null
  const k0 = trimSet(ln.slice(0, j), '"\' \t')
  return [ASCII_KEY.test(k0) ? k0.toLowerCase() : fold(k0), ln.slice(j + 1)]
}

/** The text of a key's value: after the colon, and the lines under it up to the next key that starts in column 0. Every line is read. */
function region(lines: string[], i: number, rest: string): string[] {
  const parts: string[] = []
  const r = cutComment(rest, true)
  if (r) parts.push(r)
  for (let j = i + 1; j < lines.length; j++) {
    const ln = lines[j] as string
    if (keyLine(ln)) break
    let s = ln.trim()
    if (s && !s.startsWith('# ') && s !== '#') {
      if (s[0] === '-') s = s.replace(/^(?:-[ \t]+)+/, '')
      if (s && s !== '-') parts.push(cutComment(s, true))
    }
  }
  return parts.filter(Boolean)
}

/** The whole values a key's value is made of (see the kit's `_tokens`): quotes are only trimmed off the ends, never followed. */
function tokens(parts: string[], commaPlain: boolean): string[] {
  if (!parts.length) return []
  const first = (parts[0] as string).replace(TAGLEAD, '')
  let pieces: string[]
  if (first.startsWith('[')) pieces = [first, ...parts.slice(1)].join(' ').split(SPLIT)
  else if (commaPlain) pieces = [first, ...parts.slice(1)].flatMap((p) => p.split(','))
  else pieces = [first, ...parts.slice(1)]
  return pieces.map(trimQ)
}

function scalarYes(lines: string[], i: number, rest: string): boolean {
  const r = cutComment(rest, false).replace(TAGLEAD, '')
  if (r) return YES_WORDS.has(nv(trimQ(r)))
  for (let j = i + 1; j < lines.length; j++) {
    const ln = lines[j] as string
    const s = ln.trim()
    if (!s || s.startsWith('#')) continue
    if (keyLine(ln) || '-[{|>'.includes(s[0] as string) || s.includes(': ')) return false
    return YES_WORDS.has(nv(trimQ(cutComment(s, false))))
  }
  return false
}

/** The kit's `extra_marks`: a plain private mark on a line that starts in column 0, exact values only. */
function extraMarked(lines: string[], tail = false): boolean {
  const yesKeys = tail ? ['private', 'archive', 'confidential', 'archived'] : ['private', 'archive']
  const statusWords = tail ? ['private', 'archive', 'archived', 'superseded'] : ['private', 'archive']
  for (let i = 0; i < lines.length; i++) {
    const kl = keyLine(lines[i] as string)
    if (!kl) continue
    const [key, rest] = kl
    if (yesKeys.includes(key)) {
      if (scalarYes(lines, i, rest)) return true
    } else if (key === 'visibility' || key === 'tags' || key === 'tag' || key === 'status') {
      const parts = region(lines, i, rest)
      const low = parts.join(' ').toLowerCase()
      if (!/priv|archiv|confid|supers|[^ -~]/.test(low)) continue // none of the four words is anywhere in it
      const toks = tokens(parts, key === 'tags' || key === 'tag')
        .filter((t) => t.length < 64)
        .map(word)
      if (key === 'visibility' && toks.includes('private')) return true
      if ((key === 'tags' || key === 'tag') && toks.some((w) => TAG_WORDS.has(w))) return true
      if (key === 'status' && toks.some((w) => statusWords.includes(w))) return true
    }
  }
  return false
}

/** Words of every top-level `status:` for the frozen rule are the kit's `top_status_words`; the bridge has no frozen rule. */

function entriesHidden(entries: Array<[string, Val]>): boolean {
  return entries.some(([k, v]) => (PRIVATE_KEYS.includes(k) && isTruthy(v)) || (k === 'status' && statusSays(v)))
}
const statusSays = (v: Val): boolean =>
  v === UNREADABLE
    ? true
    : typeof v === 'string'
      ? statusStarts(v, PRIVATE_STATUS)
      : Array.isArray(v)
        ? v.some(statusSays)
        : false

/** The old rule for one block of lines: undecided, or a confidential or archived mark, or a private status. */
function blockHidden(block: string[], closed: boolean, truncated: boolean): boolean {
  const { entries, bad } = scanBlock(block)
  return (!closed && truncated) || bad || entriesHidden(entries)
}

/** The kit's `tail_marks`: a mark in the run of lines right after a header closed by `---` or `...`; exact values only. */
function tailMarked(after: string[], end: number): boolean {
  let j = end + 1
  const n = after.length
  const isFence = (l: string) => l.trimEnd() === '---' || l.trimEnd() === '...'
  while (j < n && !(after[j] as string).trim()) j++
  if (
    j >= n ||
    !(isFence(after[j] as string) || ((after[j] as string).length <= 2048 && TAILKEY.test(after[j] as string)))
  )
    return false
  while (j < n && (isFence(after[j] as string) || !(after[j] as string).trim())) j++
  const run: string[] = []
  while (j < n && run.length < MAX_RUN) {
    const l = after[j] as string
    if (!l.trim() || isFence(l) || l.length > 2048) break
    run.push(l)
    j++
  }
  return run.length > 0 && extraMarked(run, true)
}

export type NoteFacts = {
  /** The kit's builder would leave this note out of the name index. */
  hidden: boolean
  /** Top-level `key: value` lines (quotes and trailing comments removed), the kit's `scan_lines`; empty with no frontmatter. */
  fields: Map<string, string>
  /** The frontmatter lines, for readers that want a list under a key. */
  block: string[]
}

const getField = (f: Map<string, string>, key: string): string | undefined => {
  if (f.has(key)) return f.get(key)
  for (const [k, v] of f) if (k.toLowerCase() === key) return v
  return undefined
}

/** The kit builder's verdict for one note's bytes (read up to READ_LIMIT + 1 bytes: one more says the file was cut). */
export function judgeNote(raw: Buffer): NoteFacts {
  const truncated = raw.length > READ_LIMIT
  const text = decodeNote(truncated ? raw.subarray(0, READ_LIMIT) : raw)
  const sp = splitBlock(text)
  if (!sp) return { hidden: false, fields: new Map(), block: [] }
  const fields = scanLines(sp.block)
  const ext = splitExt(text) as Ext
  // the short header (up to the first fence) is read for marks on every line that starts in column 0; when an open quote swallowed that
  // fence, the longer header is read for exact marks too; quotes never skip or judge a line
  const extra =
    extraMarked(sp.block) ||
    ext.bad ||
    (sp.closed && ext.shortEnd !== null && tailMarked(ext.all, ext.shortEnd)) ||
    (ext.swallowed && (extraMarked(ext.lines, true) || (ext.longEnd !== null && tailMarked(ext.all, ext.longEnd))))
  const marked = blockHidden(sp.block, sp.closed, truncated)
  const status = trimSet(String(getField(fields, 'status') ?? '').trim(), '"\'')
    .trim()
    .toLowerCase()
  const priv = String(fields.get('privacy') ?? '').toUpperCase()
  const hidden =
    ['superseded', 'archived'].includes(status) ||
    isTruthy(getField(fields, 'archived')) ||
    isTruthy(getField(fields, 'confidential')) ||
    marked ||
    extra ||
    priv.includes('EXTRA-SENSITIVE') ||
    priv.includes('EXTRA SENSITIVE')
  return { hidden, fields, block: sp.block }
}
