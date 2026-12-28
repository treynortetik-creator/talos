// "Notes that may matter" (the TypeScript twin of kit/hooks/memory-reflex.py). A thread's own session never runs the kit hook, so
// the bridge does the same lookup for it: find the names an owner message uses, resolve them against the gazetteer the kit already
// builds from the owner's own wiki (kit/scripts/wiki-gazetteer.py), and hand back up to three POINTERS (root, path, title, one
// line, the start of the note). The matcher is a faithful port, rule for rule: alias, then exact title, then a unique surname;
// a name that lands on two notes is dropped; precision over recall. After those, and ranked LAST, come the looser person forms
// (reflex-names.ts: "R. Harlow", "Harlow, Robin", a one-letter surname typo); they never replace a strict hit. test/memory-reflex-parity.test.ts runs the python hook and
// this port over the same cases and requires the same notes in the same order.
//
// What it adds over the hook: a pointer is given only for a note the memory browser's scope (scope.ts) says is readable, so the
// OS fence and every deny rule stay as they are, and a note is pointed at once per thread session: the list is kept in the state
// folder (reflex-sessions/thread-<id>.json, the file the hook's `reset` mode deletes after a compaction or a clear), and a list
// not written for 6 hours is forgotten, for a thread whose settings do not run that hook. It reads no model and no index, it
// never throws (any failure is "no pointers"), and it never logs a message.
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { type MemoryIndexInfoT, projectOf } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { MAIN_LANE, threadOfLane } from '../session-lane.ts'
import { loadMemoryConfig, memoryJsonMtime } from './config.ts'
import { buildIndex, NEVER_SINGLE, notesFingerprint, titleAndDescription } from './index-build.ts'
import { atOnce, inPieces, type Steps } from './pieces.ts'
import { openShareable } from './project-note.ts'
import { norm } from './reflex-fold.ts'
import { looseMatches } from './reflex-names.ts'
import { defuseNote } from './reflex-sanitize.ts'
import { asText, MemoryScope } from './scope.ts'
import { splitFrontmatter } from './text.ts'

export const MAX_POINTERS = 3
const MAX_DESC_WORDS = 26
const MAX_CHARS_IN = 6000
const MAX_NGRAM = 6
const EXCERPT_CHARS = 400
const READ_BYTES = 16 * 1024
export const KILL_NAME = 'memory-reflex.off'

const CONNECTORS = new Set(['of', 'the', 'and', 'vs', 'for', 'de', 'van', 'von', 'la', 'di', 'da', 'le', 'du'])
// capitalised words that open a sentence/command but are not part of a name (the hook's list)
const OPENERS = new Set(
  `ask tell ping email text call thanks thank hey hi hello cc and see per with from for did does do what who
whom when why how can could would should will is are was were check send loop remind say said let make get add
update review read open run show find draft write schedule meet meeting also then so but or if now ok okay yes no
please just is its it's i we you he she they my our your his her their give pull grab fetch look tag note log
forward reply forwarded dm slack zoom re fwd after before about on in at to by of as this that these those here
there where which while until once again still`.split(/\s+/),
)

// python's \s and \S are the unicode white space of str.isspace(); JavaScript's differ at U+001C-U+001F, U+0085 and U+FEFF
const WS = String.raw`\t\n\v\f\r \x1c-\x1f\x85\xa0  -     　`
const NS = `[^${WS}]`
const TOK = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu
const SEP_OK = /^(?:[ \t]+|-)\n?$/ // python's `$` also matches before a final newline
/**
 * A run of more than LONG_RUN characters with no space in it is blanked first. It holds no name a person would type, and the
 * email pattern below (the hook's own) takes cubic time on a long run of `@` with no `.`: 6000 of them held read_inbound for 90 s
 * (review 2026-11-15). Bounded runs keep the worst case to tens of ms. The python hook has the same pattern but its own process
 * and a hook timeout, so this is the one place the port differs from it on purpose.
 */
const LONG_RUN = 128
const STRIP: RegExp[] = [
  new RegExp(`${NS}{${LONG_RUN + 1},}`, 'g'),
  /```[\s\S]*?```/g,
  /`[^`\n]*`/g,
  new RegExp(`https?://${NS}+`, 'g'),
  new RegExp(`${NS}+@${NS}+\\.${NS}+`, 'g'),
  new RegExp(`${NS}*/${NS}*`, 'g'),
]
const SENT_LEAD = new Set([...' \t"\'([{*_>#“‘'])
const SENT_END = new Set([...'.!?:;\n\r'])
const LOWER = /[\p{Lowercase}\p{Lt}]/u
const UPPER = /\p{Uppercase}/u
const ALNUM = /^[\p{L}\p{N}]$/u

/** python str.isupper(): no lowercase or titlecase letter, and at least one uppercase one. */
const isUpperStr = (s: string) => !LOWER.test(s) && UPPER.test(s)
/** The code point that ends just before `end`. */
function cpBefore(text: string, end: number): string {
  const lo = text.charCodeAt(end - 1)
  if (lo >= 0xdc00 && lo <= 0xdfff && end >= 2) {
    const hi = text.charCodeAt(end - 2)
    if (hi >= 0xd800 && hi <= 0xdbff) return text.slice(end - 2, end)
  }
  return text.slice(end - 1, end)
}

type Tok = { raw: string; k: string; s: number; e: number; ss: boolean; join: boolean }

/** Code, URLs, e-mail addresses and paths blanked, each by as many spaces as it had characters (offsets stay true). */
function stripText(input: string): string {
  let text = input
  for (const rx of STRIP) text = text.replace(rx, (m) => ' '.repeat(m.length))
  return text
}

function tokenize(input: string): Tok[] {
  const text = stripText(input)
  const toks: Tok[] = []
  for (const m of text.matchAll(TOK)) {
    const raw = m[0]
    const s = m.index as number
    const e = s + raw.length
    // sentence start: nothing but quotes, brackets and bullets between here and a terminator or the line start
    let j = s - 1
    while (j >= 0 && SENT_LEAD.has(text[j] as string)) j--
    const ss = j < 0 || SENT_END.has(text[j] as string)
    // "Node.js", "report.md", "notes.Final": a dotted token is a file or domain, not a name
    const dotted =
      /^\.[A-Za-z0-9]/.test(text.slice(e, e + 2)) ||
      (s >= 2 && text[s - 1] === '.' && ALNUM.test(cpBefore(text, s - 1)))
    toks.push({ raw, k: dotted ? '' : norm(raw), s, e, ss, join: false })
  }
  for (let i = 0; i < toks.length - 1; i++) {
    const a = toks[i] as Tok
    a.join = SEP_OK.test(text.slice(a.e, (toks[i + 1] as Tok).s))
  }
  return toks
}

const caseState = (raw: string): 'caps' | 'title' | 'lower' => {
  if ([...raw].length > 1 && isUpperStr(raw)) return 'caps'
  const first = String.fromCodePoint(raw.codePointAt(0) as number)
  return isUpperStr(first) ? 'title' : 'lower'
}
const isCapWord = (t: Tok) => isUpperStr(String.fromCodePoint(t.raw.codePointAt(0) as number)) && t.raw !== 'I'

export type GazNote = { p: string; t: string; d: string; e?: number; pe?: number }
export type Gazetteer = {
  notes: GazNote[]
  alias: Map<string, number[]>
  title: Map<string, number[]>
  surname: Map<string, number[]>
  given: Map<string, number[]>
  ordinary: Set<string>
  caps: Set<string>
  ignore: Set<string>
  /** Who built the file and from what (`source: 'bridge'` is this module's own build; the kit's builder writes none). */
  meta?: { source?: string; sig?: string; built?: number; nsig?: string }
}

const uniq = (xs: number[]): number[] => [...new Set(xs)]

function resolve(toks: Tok[], g: Gazetteer): Array<{ idx: number; arm: number; len: number; pos: number }> {
  const { notes, alias, title, surname, given, ordinary, caps, ignore } = g
  const ranked: Array<{ idx: number; arm: number; len: number; pos: number }> = []
  const note = (i: number) => notes[i] as GazNote
  const nameWord = (i: number) => {
    const t = toks[i] as Tok
    return isCapWord(t) && !(t.ss && OPENERS.has(t.k))
  }
  const isolated = (i: number) => {
    const prev = i > 0 && (toks[i - 1] as Tok).join && nameWord(i - 1)
    const next = i + 1 < toks.length && (toks[i] as Tok).join && nameWord(i + 1)
    return !(prev || next)
  }
  const ruleOkMulti = (nt: GazNote, n: number, sl: Tok[]) => {
    if (nt.pe) return true // a person's full name: any case
    if (nt.e && n >= 3) return true
    return sl.every((t) => isCapWord(t) || CONNECTORS.has(t.k))
  }
  const N = toks.length
  let i = 0
  while (i < N) {
    let matched = false
    // multi-word spans, longest first
    const top = Math.min(MAX_NGRAM, N - i)
    for (let n = top; n > 1; n--) {
      let joined = true
      for (let d = 0; d < n - 1; d++) if (!(toks[i + d] as Tok).join) joined = false
      if (!joined) continue
      const sl = toks.slice(i, i + n)
      const key = sl.map((t) => t.k).join(' ')
      let hits: number[]
      let arm: number
      const viaAlias = alias.get(key)
      const viaTitle = title.get(key)
      if (viaAlias) {
        hits = [...viaAlias]
        arm = 0
      } else if (viaTitle) {
        hits = viaTitle.filter((h) => ruleOkMulti(note(h), n, sl))
        arm = 1
      } else continue
      if (!hits.length) continue
      hits = uniq(hits)
      if (hits.length < 2) ranked.push({ idx: hits[0] as number, arm, len: n, pos: (sl[0] as Tok).s })
      i += n
      matched = true
      break
    }
    if (matched) continue
    // single word
    const t = toks[i] as Tok
    const k = t.k
    const st = caseState(t.raw)
    if (k && !ignore.has(k) && (k.length >= 3 || alias.has(k))) {
      const viaAlias = alias.get(k)
      if (viaAlias) {
        // an explicit alias: any case, trusted. Except a first name that sits inside a longer capitalised name ('Sam' in 'Sam Rivera'):
        // that is another person, whom no note names (a note's own full name was resolved above), so the alias is not read
        const hits = uniq(viaAlias)
        const neighbour = (j: number) => {
          const w = toks[j] as Tok
          return nameWord(j) && !NEVER_SINGLE.has(w.k) && !(w.raw.length > 1 && isUpperStr(w.raw)) && !ordinary.has(w.k)
        }
        const insideLongerName =
          st !== 'lower' &&
          given.has(k) &&
          ((i > 0 && (toks[i - 1] as Tok).join && neighbour(i - 1)) ||
            (i + 1 < toks.length && t.join && neighbour(i + 1)))
        if (!insideLongerName && hits.length < 2) ranked.push({ idx: hits[0] as number, arm: 0, len: 1, pos: t.s })
      } else {
        let okCase = st === 'title' || (st === 'caps' && caps.has(k))
        const tit = (title.get(k) ?? []).filter((h) => note(h).e)
        const first = tit[0]
        // "quasarfin", "acmecorp": coined names
        if (st === 'lower' && tit.length && !ordinary.has(k) && k.length >= 5 && !note(first as number).pe)
          okCase = true
        // "Ready" opens sentences; "Orrery" does not
        if (okCase && ordinary.has(k) && (st !== 'title' || t.ss)) okCase = false
        if (okCase) {
          let main = [...tit]
          if (st === 'title' && surname.has(k) && isolated(i)) main = main.concat(surname.get(k) as number[])
          main = uniq(main)
          if (main.length) {
            const cands = uniq(main.concat(main.some((h) => note(h).pe) ? (given.get(k) ?? []) : []))
            if (cands.length < 2) {
              const idx = main[0] as number
              ranked.push({ idx, arm: tit.includes(idx) ? 1 : 2, len: 1, pos: t.s })
            }
          }
        }
      }
    }
    i++
  }
  return ranked
}

/** python `str.lstrip()`: its white space, not JavaScript's. */
const pyLstrip = (s: string) => s.replace(new RegExp(`^[${WS}]+`), '')

/**
 * The notes (indexes into `gaz.notes`) the words name, best first, each note once: alias before title before surname, a longer
 * span first, an entity before a concept, then the earlier in the message. The hook then takes the first three that pass its own
 * checks; callers here do the same (`notesFor`).
 */
export function matchNames(text: string, gaz: Gazetteer): number[] {
  let head = pyLstrip(text)
  if ([...head].length > MAX_CHARS_IN) head = [...head].slice(0, MAX_CHARS_IN).join('')
  if (!head.trim()) return []
  const toks = tokenize(head)
  if (!toks.length) return []
  const ranked = resolve(toks, gaz)
  // the looser person forms, LAST: a note a strict arm found is never added again or moved
  const have = new Set(ranked.map((r) => r.idx))
  for (const h of looseMatches(stripText(head), gaz))
    if (!have.has(h.idx)) {
      have.add(h.idx)
      ranked.push({ idx: h.idx, arm: 3, len: 2, pos: 0 })
    }
  const ent = (r: { idx: number }) => ((gaz.notes[r.idx] as GazNote).e ? 0 : 1)
  ranked.sort((a, b) => a.arm - b.arm || b.len - a.len || ent(a) - ent(b) || a.pos - b.pos)
  const seen = new Set<string>()
  const out: number[] = []
  for (const r of ranked) {
    const p = (gaz.notes[r.idx] as GazNote).p
    if (seen.has(p)) continue
    seen.add(p)
    out.push(r.idx)
  }
  return out
}

// ---- the gazetteer file ---------------------------------------------------------------------------------------------------

/** `<XDG_STATE_HOME or ~/.local/state>/talos/<folder>-<sha1(folder)[:8]>/gazetteer.json`: kit/hooks/_talos_common.py state_dir(). */
export function gazetteerPath(agentRoot: string, env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_STATE_HOME || join(env.HOME || homedir(), '.local', 'state')
  const slug = `${basename(agentRoot) || 'agent'}-${createHash('sha1').update(agentRoot, 'utf8').digest('hex').slice(0, 8)}`
  return join(base, 'talos', slug, 'gazetteer.json')
}

const isIdx = (v: unknown, n: number): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) < n
function table(v: unknown, n: number): Map<string, number[]> | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null
  const out = new Map<string, number[]>()
  for (const [k, list] of Object.entries(v)) {
    if (!Array.isArray(list) || !list.every((x) => isIdx(x, n))) return null
    out.set(k, list as number[])
  }
  return out
}
const strings = (v: unknown): Set<string> | null =>
  v === undefined
    ? new Set()
    : Array.isArray(v) && v.every((x) => typeof x === 'string')
      ? new Set(v as string[])
      : null

/**
 * The exclusion `format` the kit's gazetteer builder writes (kit/scripts/wiki-gazetteer.py FORMAT_VERSION, which the hook's GAZ_FORMAT
 * repeats). A file of another format may list a note the current rule hides (it is rebuilt at the next session start, but a headless run
 * does not rebuild), so it is not read at all: no pointers until the rebuilt file is there.
 */
export const GAZETTEER_FORMAT = 4

function parseGazetteer(raw: unknown): Gazetteer | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (o.version !== 1 || o.format !== GAZETTEER_FORMAT || !Array.isArray(o.notes)) return null
  const notes: GazNote[] = []
  for (const n of o.notes) {
    if (typeof n !== 'object' || n === null) return null
    const x = n as Record<string, unknown>
    if (typeof x.p !== 'string' || typeof x.t !== 'string') return null
    notes.push({ p: x.p, t: x.t, d: typeof x.d === 'string' ? x.d : '', e: x.e ? 1 : 0, pe: x.pe ? 1 : 0 })
  }
  const alias = table(o.alias, notes.length)
  const title = table(o.title, notes.length)
  const surname = table(o.surname, notes.length)
  const given = table(o.given, notes.length)
  const ordinary = strings(o.ordinary)
  const caps = strings(o.caps)
  const ignore = strings(o.ignore)
  if (!alias || !title || !surname || !given || !ordinary || !caps || !ignore) return null
  return {
    notes,
    alias,
    title,
    surname,
    given,
    ordinary,
    caps,
    ignore,
    meta: {
      source: typeof o.source === 'string' ? o.source : undefined,
      sig: typeof o.roots_sig === 'string' ? o.roots_sig : undefined,
      built: typeof o.built_ms === 'number' ? o.built_ms : undefined,
      nsig: typeof o.notes_sig === 'string' ? o.notes_sig : undefined,
    },
  }
}

const loaded = new Map<string, { mtimeMs: number; size: number; gaz: Gazetteer | null }>()

/** The gazetteer at `path`, cached until the file changes. Null when it is missing, unreadable, not JSON, not version 1 or not the current `format`. */
export function loadGazetteer(path: string): Gazetteer | null {
  try {
    const st = statSync(path)
    const hit = loaded.get(path)
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.gaz
    let gaz: Gazetteer | null = null
    try {
      gaz = parseGazetteer(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      gaz = null
    }
    loaded.set(path, { mtimeMs: st.mtimeMs, size: st.size, gaz })
    return gaz
  } catch {
    loaded.delete(path)
    return null
  }
}

// ---- pointers -------------------------------------------------------------------------------------------------------------

export type NotePointer = {
  root: string
  path: string
  title: string
  description: string
  /** `updated YYYY-MM-DD` (frontmatter `updated:`), else `created YYYY-MM-DD`, else `undated`. */
  date: string
  excerpt: string
}

const DATE_RE = /^(updated|created):[ \t]*["']?(\d{4}-\d{2}-\d{2})/gm
/** The date a note says about itself, from the first 3,000 characters: the hook's `note_date`. */
export function noteDate(raw: string): string {
  const { front } = splitFrontmatter(raw.slice(0, 3000)) // a BOM, CRLF and spaces after the fence: the hook's note_date reads the same
  if (front) {
    const found = new Map<string, string>()
    for (const m of front.matchAll(DATE_RE)) found.set(m[1] as string, m[2] as string)
    for (const k of ['updated', 'created']) if (found.has(k)) return `${k} ${found.get(k)}`
  }
  return 'undated'
}

/** The hook's `clip`: wikilinks and emphasis out, leading bullets out, at most `n` words. */
function clip(desc: string, n: number): string {
  let d = desc.replace(/\[\[([^\]|]*)(?:\|([^\]]*))?\]\]/g, (_m, a: string, b?: string) => b || a)
  d = d.replace(/[*`_]{1,3}/g, '')
  d = d.replace(/^[^\p{L}\p{N}_"'([]+/u, '')
  const w = d.split(new RegExp(`[${WS}]+`)).filter(Boolean)
  return w.length <= n ? w.join(' ') : `${w.slice(0, n).join(' ')}...`
}

/** The first ~400 characters of a note's body, white space collapsed, cut back to a word, "…" when cut. */
export function excerptOf(body: string, max = EXCERPT_CHARS): string {
  const flat = body.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  let cut = flat.slice(0, max)
  if (flat[max] !== ' ') {
    const sp = cut.lastIndexOf(' ')
    if (sp > 0) cut = cut.slice(0, sp)
    else if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1)
  }
  return `${cut.trimEnd()}…`
}

/** The memory root a note path (relative to the agent folder) falls under, and the path inside it. First root wins. */
function rootOf(scope: MemoryScope, p: string): { root: string; rel: string } | null {
  for (const r of scope.roots) {
    const base = r.cfg.path.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')
    if (!base || base === '.') {
      if (p) return { root: r.id, rel: p }
    } else if (p.startsWith(`${base}/`) && p.length > base.length + 1)
      return { root: r.id, rel: p.slice(base.length + 1) }
  }
  return null
}

/** The most characters a pointer shows of a note's title and of its description (code points), as the python hook does. */
export const CAP_TITLE = 200
export const CAP_DESC = 400
const cut = (s: string, n: number) => [...s].slice(0, n).join('')

/**
 * A note's title and description as a pointer shows them: sanitised, edited (the description clipped to MAX_DESC_WORDS words), and
 * sanitised AGAIN, because an edit can rebuild what the first pass broke (`<*system-reminder*>` loses its asterisks in `clip`),
 * then cut to the caps. The title keeps its parenthetical here (the python hook's line drops it; the parity test strips it).
 * The python hook's `field()`.
 */
export function pointerFields(
  note: { t: string; d: string },
  defuse: (s: string) => string = defuseNote,
): { title: string; description: string } {
  return {
    title: cut(defuse(cut(note.t, CAP_TITLE * 4)), CAP_TITLE),
    description: cut(defuse(clip(defuse(cut(note.d, CAP_DESC * 4)), MAX_DESC_WORDS)), CAP_DESC),
  }
}

export type ReflexDeps = {
  /** The sanitiser (a test injects one that throws: a failure shows no pointers at all). */
  defuse?: (s: string) => string
  gaz: Gazetteer
  scope: MemoryScope
  /** `root/path` of every note already pointed at in this process; the ones chosen are added. */
  seen: Set<string>
}

/** Up to three pointers for the notes the words name that the scope says are readable and that were not pointed at before. */
export function notesFor(text: string, deps: ReflexDeps): NotePointer[] {
  try {
    return pointersFor(text, deps)
  } catch {
    return [] // sanitising (or anything else) failed: no pointers at all, and none marked as sent
  }
}

function pointersFor(text: string, deps: ReflexDeps): NotePointer[] {
  const defuse = deps.defuse ?? defuseNote
  const out: NotePointer[] = []
  const paths = new Set<string>()
  const chosenIdx: number[] = []
  for (const idx of matchNames(text, deps.gaz)) {
    if (out.length >= MAX_POINTERS) break
    const note = deps.gaz.notes[idx] as GazNote
    // a file NAME is note text too: one that carries a tag, an order or a hidden character is never pointed at
    if (defuse(note.p) !== note.p || note.p.includes('===')) continue
    const at = rootOf(deps.scope, note.p)
    // a note is "seen" under its root-and-path key (this side) or its agent-folder path (the kit hook, which shares the thread list)
    if (!at || deps.seen.has(`${at.root}/${at.rel}`) || deps.seen.has(note.p) || paths.has(note.p)) continue
    // THE gate (issue 2057): the note is read now, through the scope (roots, folder marks, deny list), and judged by the kit's privacy
    // rule on what is in it today (project-note.ts). The index only says where to look; a stale or planted one gets no pointer past here.
    // The title and description come from this same read, so words the owner corrected or removed since the index was built are never shown.
    const got = openShareable(deps.scope, at.root, at.rel)
    if (!got) continue
    const { opened: o, head: whole, facts } = got
    let body: string | null = null
    let date = 'undated'
    let now = { t: '', d: '' }
    try {
      now = titleAndDescription(facts.fields, note.p)
      const buf = asText(whole.subarray(0, READ_BYTES), o.size > READ_BYTES)
      if (buf) {
        const raw = buf.toString('utf8')
        body = splitFrontmatter(raw).body
        date = noteDate(raw)
      }
    } finally {
      o.close()
    }
    if (body === null) continue
    paths.add(note.p)
    chosenIdx.push(idx)
    const { title, description } = pointerFields(now, defuse)
    out.push({ root: at.root, path: at.rel, title, description, date, excerpt: defuse(excerptOf(body)) })
  }
  // marked only once every pointer was made: a read that throws part way gives none, and none are spent
  for (const p of out) deps.seen.add(`${p.root}/${p.path}`)
  for (const idx of chosenIdx) deps.seen.add((deps.gaz.notes[idx] as GazNote).p)
  return out
}

// ---- the bridge's side ----------------------------------------------------------------------------------------------------

const scopes = new WeakMap<
  BridgeContext,
  { mtimeMs: number; scope: MemoryScope | null; pointers: boolean; agentDir: string; maxBytes: number }
>()

/**
 * The memory scope a thread session reads through: the one memory.json describes, built here because `ctx.memory` is only the
 * live main bridge's. Null (no pointers, and the tool says "not found") when there is no memory.json, it is off, only for the screen or
 * unreadable, or a switch is off. Projects may receive shareable pointers with lookup on. They can open notes only
 * through memory_lookup, never through the broader memory_note_read. `thread` null is the main session, which has no switch of its own.
 */
export function scopeFor(
  ctx: BridgeContext,
  thread: string | null | undefined = ctx.worker?.thread,
  purpose: 'read' | 'pointers' = 'read',
): { scope: MemoryScope; agentDir: string; maxBytes: number } | null {
  try {
    const t = ctx.config.config.threads.find((x) => x.id === thread)
    const project = projectOf(t)
    if (t?.session_opts?.memory === false || (project && (purpose !== 'pointers' || !project.lookup))) return null
    const s = memoryScope(ctx)
    return s?.pointers ? s : null
  } catch {
    return null
  }
}

/**
 * The notes memory.json describes, whatever thread asks; null while Memory is off. `pointers` false: they are there to be looked up, and none
 * comes along with a message by itself. Cached until memory.json changes; a failed load is not, so a folder that was away (a drive not
 * mounted yet) works again once it is back.
 */
export function memoryScope(
  ctx: BridgeContext,
): { scope: MemoryScope; pointers: boolean; agentDir: string; maxBytes: number } | null {
  try {
    if (!ctx.config.config.memory_browser) return null
    const mtimeMs = memoryJsonMtime(ctx.env.home)
    let hit = scopes.get(ctx)
    if (!hit || hit.mtimeMs !== mtimeMs) {
      const cfg = loadMemoryConfig(ctx.env.home)
      hit = {
        mtimeMs,
        scope: cfg.ok && cfg.config.enabled ? new MemoryScope(cfg.config) : null,
        pointers: cfg.ok && cfg.config.pointers !== false,
        agentDir: cfg.ok ? cfg.config.agent_dir : '',
        maxBytes: cfg.ok ? cfg.config.max_file_kb * 1024 : 0,
      }
      if (cfg.ok) scopes.set(ctx, hit)
      else scopes.delete(ctx)
    }
    return hit.scope
      ? { scope: hit.scope, pointers: hit.pointers, agentDir: hit.agentDir, maxBytes: hit.maxBytes }
      : null
  } catch {
    return null
  }
}

/** A thread's list of notes already pointed at is forgotten when it was last written this long ago (6 hours). */
export const SENT_TTL_MS = 6 * 3600_000
const THREAD_ID = /^[a-z][a-z0-9_]{0,31}$/

type Sent = { set: Set<string>; ts: number; file: string; wrote: boolean }
const pointed = new WeakMap<BridgeContext, Map<string, Sent>>()

/**
 * The list of notes already pointed at in one session. It lives in the state folder, `reflex-sessions/thread-<lane>.json`
 * ({sent, ts}), the same folder and shape the hook's `reset` mode works in: the hook deletes the file after a compaction or a
 * clear, and the next lookup finds none and starts again. Where that hook is not registered for the thread, the list expires 6
 * hours after its last write instead. A file that cannot be written leaves the list in memory only, which is the old behaviour.
 */
function sentFor(ctx: BridgeContext, stateDir: string, lane: string): Sent {
  const file = join(stateDir, 'reflex-sessions', `thread-${lane}.json`)
  const byLane = pointed.get(ctx) ?? new Map<string, Sent>()
  pointed.set(ctx, byLane)
  const mem = byLane.get(lane)
  const now = ctx.clock.now()
  let cur: Sent = mem && mem.file === file ? mem : { set: new Set(), ts: now, file, wrote: false }
  try {
    if (lstatSync(file).isSymbolicLink()) throw new Error('a link is not a sent list')
    const d = JSON.parse(readFileSync(file, 'utf8')) as { sent?: unknown; ts?: unknown }
    const sent = Array.isArray(d.sent) ? d.sent.filter((x): x is string => typeof x === 'string') : []
    cur = { set: new Set(sent), ts: typeof d.ts === 'number' ? d.ts : 0, file, wrote: true }
  } catch {
    // no file: nothing was sent yet, or a reset deleted it after we wrote one
    if (cur.wrote) cur = { set: new Set(), ts: now, file, wrote: false }
  }
  if (now - cur.ts > SENT_TTL_MS) cur = { set: new Set(), ts: now, file, wrote: cur.wrote }
  byLane.set(lane, cur)
  return cur
}

function saveList(file: string, data: object): boolean {
  try {
    const dir = dirname(file)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (lstatSync(dir).isSymbolicLink()) return false // never written through a link
    // a temp file made here (never through a link), then renamed over the list: a link planted AT the list is replaced, not followed
    const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** A direct correction can name a note already shown. Keep only the latest public note paths per thread, never the message. */
function flagCorrection(text: string, gaz: Gazetteer, scope: MemoryScope, sent: Sent, now: number) {
  if (!/^\s*(?:correction:|actually,|no,|that[’']s (?:wrong|incorrect)\b|you got .{1,50} wrong\b)/i.test(text)) return
  if (
    process.env.TALOS_NO_GAPLOG === '1' ||
    process.env.TALOS_GAP_LOG_OFF === '1' ||
    existsSync(join(dirname(sent.file), '..', 'gap-log.off'))
  )
    return
  const paths = notesFor(text, { gaz, scope, seen: new Set() }).flatMap(({ root, path }) => {
    const dir = scope.root(root)?.dir
    if (!dir) return []
    const name = relative(scope.agentReal, join(dir, path))
    return /^(?:memory\/)?wiki\//.test(name) ? [name] : []
  })
  if (paths.length) saveList(`${sent.file}.review`, { paths, ts: now })
}

/** Forgets which notes this process already pointed at, and the files that hold them (tests, and a restart keeps the file). */
export function forgetPointers(ctx: BridgeContext): void {
  for (const s of pointed.get(ctx)?.values() ?? []) rmSync(s.file, { force: true })
  pointed.delete(ctx)
}

// ---- the bridge's own index (issue 2057) -----------------------------------------------------------------------------------

/** How often the notes are looked at again for a change (a walk of file times, no reads). A change of the roots is seen at once. */
export const INDEX_RECHECK_MS = 60_000
const checks = new Map<string, { at: number; sig: string }>()
const inMemory = new Map<string, Gazetteer>()
/** The build under way for each index: one that is no longer named here was overtaken, and keeps its result to itself. */
const runs = new Map<string, symbol>()
const problems = new Map<string, string>()
const logged = new Set<string>()

const sigOf = (scope: MemoryScope, agentDir: string): string =>
  createHash('sha1')
    .update(JSON.stringify([agentDir, scope.roots.map((r) => [r.id, r.cfg.path, r.cfg.include, r.cfg.exclude])]))
    .digest('hex')

/** The memory roots are set but no usable index could be had: what to tell the owner (doctor, Settings), or null. */
export function indexProblem(path: string): string | null {
  return problems.get(path) ?? null
}

/** The `format` number written in the file at `path`, or null when there is none to read. */
function peekFile(path: string): { format: number | null; source: string | null } {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8')) as { format?: unknown; source?: unknown }
    return {
      format: typeof o.format === 'number' ? o.format : null,
      source: typeof o.source === 'string' ? o.source : null,
    }
  } catch {
    return { format: null, source: null }
  }
}

/** Does any memory root hold the kit's wiki folder (or sit above it)? Then the roots, not the kit's file, say what may be listed there. */
function rootsCoverKitWiki(s: { scope: MemoryScope; agentDir: string }): boolean {
  for (const wiki of [join(s.agentDir, 'wiki'), join(s.agentDir, 'memory', 'wiki')]) {
    let real: string
    try {
      real = realpathSync(wiki)
    } catch {
      continue
    }
    if (s.scope.roots.some((r) => real === r.dir || real.startsWith(`${r.dir}${sep}`))) return true
  }
  return false
}

/**
 * The index lookups read, kept in line with the memory roots set in Talos. mode 'lookup' (a message): builds only when there is no usable index
 * at all, and never walks the notes otherwise. mode 'refresh' (bridge start, then a timer): rebuilds when the roots changed, when the SET of files
 * the scope shows changed (a copy with an old time, a rename, a delete, a folder that became private), or when the kit (which knows only its own
 * wiki/ folder) wrote the file. A kit file with notes is kept only when no root covers the kit's wiki/ and the roots give nothing. A file of a newer
 * format than this reads is never overwritten (the build is kept in memory). The pointer check is the gate, not this. Never throws.
 * Between two steps anything may happen: another build, other folders, Memory off. So what it built is written only if it is still wanted.
 */
function* ensureIndex(
  ctx: BridgeContext,
  s: { scope: MemoryScope; agentDir: string },
  path: string,
  mode: 'lookup' | 'refresh',
): Steps<Gazetteer | null> {
  const now = ctx.clock.now()
  const run = Symbol()
  let gaz = loadGazetteer(path) ?? inMemory.get(path) ?? null
  try {
    if (mode === 'lookup' && gaz) return gaz
    const sig = sigOf(s.scope, s.agentDir)
    const last = checks.get(path)
    if (mode === 'lookup' && !runs.has(path) && last && last.sig === sig && now - last.at < INDEX_RECHECK_MS) return gaz // tried a moment ago
    checks.set(path, { at: now, sig })
    runs.set(path, run)
    const m = gaz?.meta
    const ours = m?.source === 'bridge' && m.sig === sig
    if (mode === 'refresh' && gaz && ours && m?.nsig === (yield* notesFingerprint(s.scope))) return gaz // nothing changed
    const built = yield* buildIndex(s.scope, { now, rootsSig: sig })
    const text = JSON.stringify(built)
    yield
    const parsed = parseGazetteer(JSON.parse(text))
    if (!parsed) throw new Error('the built index did not parse')
    yield
    const s2 = scopeFor(ctx, null)
    gaz = loadGazetteer(path) ?? inMemory.get(path) ?? null // the kit may have written its file meanwhile
    if (runs.get(path) !== run || !s2 || sigOf(s2.scope, s2.agentDir) !== sig) return gaz
    // only the kit's file: one this bridge built for folders since unpicked must not stay
    if (
      gaz &&
      gaz.meta?.source !== 'bridge' &&
      built.notes.length === 0 &&
      gaz.notes.length > 0 &&
      !rootsCoverKitWiki(s)
    )
      return gaz
    const disk = peekFile(path).format
    // a file of a newer format is never overwritten; an EMPTY index is never written over an older file either (the kit would not
    // rebuild it: it keeps what it finds at its own format, and the older file is rebuilt by the kit when it is next stale)
    if (disk !== null && (disk > GAZETTEER_FORMAT || (disk < GAZETTEER_FORMAT && built.notes.length === 0)))
      inMemory.set(path, parsed)
    else
      try {
        const dir = dirname(path)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (lstatSync(dir).isSymbolicLink()) throw new Error('the state folder is a link')
        const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`
        writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' })
        renameSync(tmp, path)
        inMemory.delete(path)
      } catch {
        inMemory.set(path, parsed) // not writable: kept for this process
      }
    problems.delete(path)
    yield
    gaz = loadGazetteer(path) ?? parsed
    yield
    if (built.notes.length === 0) setProblem(ctx, path, 'the memory folders hold no note the name index may list')
    return gaz
  } catch (e) {
    setProblem(ctx, path, `the name index could not be built (${(e as Error).message})`)
    return gaz
  } finally {
    if (runs.get(path) === run) runs.delete(path)
  }
}

function setProblem(ctx: BridgeContext, path: string, reason: string): void {
  problems.set(path, reason)
  if (logged.has(path + reason)) return
  logged.add(path + reason)
  try {
    ctx.log?.warn('memory name index unusable', { reason })
  } catch {
    // logging is best effort
  }
}

const OFF_MARK = 'written by the Talos bridge: Memory is off. It removes this file when Memory is on again.\n'

/** Is Memory on for this agent folder: the app switch AND memory.json. null when there is no usable memory.json (nothing to say either way). */
function memoryState(ctx: BridgeContext): { on: boolean; agentDir: string } | null {
  const cfg = loadMemoryConfig(ctx.env.home)
  if (!cfg.ok) return null
  return { on: Boolean(ctx.config.config.memory_browser && cfg.config.enabled), agentDir: cfg.config.agent_dir }
}

/**
 * The kit hook cannot read the app's own switch, so the bridge leaves it a marker (the file the hook already honours as its off switch)
 * while Memory is off, and takes it away when Memory is on again. A marker the bridge did not write (the owner's own switch, Chronos)
 * is never touched.
 */
function syncOffMarker(ctx: BridgeContext): void {
  try {
    const st = memoryState(ctx)
    if (!st) return
    const mark = join(dirname(gazetteerPath(st.agentDir, process.env)), KILL_NAME)
    const ours = (() => {
      try {
        return readFileSync(mark, 'utf8') === OFF_MARK
      } catch {
        return false
      }
    })()
    if (st.on) {
      if (ours) rmSync(mark, { force: true })
    } else if (!existsSync(mark)) {
      mkdirSync(dirname(mark), { recursive: true, mode: 0o700 })
      writeFileSync(mark, OFF_MARK, { mode: 0o600, flag: 'wx' })
    }
  } catch {
    // best effort
  }
}

/**
 * Memory is off (the app switch, or memory.json says enabled: false): an index the bridge built must not stay for the kit hook to point at. Only
 * a bridge-built file is removed (never the kit's), and only for a global switch: one thread's own memory setting leaves it alone.
 */
function dropIndexIfMemoryOff(ctx: BridgeContext): void {
  syncOffMarker(ctx)
  try {
    const cfg = loadMemoryConfig(ctx.env.home)
    if (!cfg.ok || (ctx.config.config.memory_browser && cfg.config.enabled)) return
    const path = gazetteerPath(cfg.config.agent_dir, process.env)
    inMemory.delete(path)
    checks.delete(path)
    runs.delete(path)
    if (peekFile(path).source === 'bridge') rmSync(path, { force: true })
  } catch {
    // best effort
  }
}

/**
 * Brings the index in line now, without a message: at bridge start and on a timer, so a terminal session's hook (which only reads
 * the file) finds an index that follows the memory roots too. Honours the same off switches as a lookup. Never throws.
 * Gives the state for Settings (issue 2059), counting only notes in the picked folders; undefined when no lookup is expected.
 */
export function refreshIndex(ctx: BridgeContext): MemoryIndexInfoT | undefined {
  return atOnce(refreshSteps(ctx))
}

/** The same in pieces, for the timer: with many notes a build takes seconds, and messages go on in between. */
export function refreshIndexInPieces(ctx: BridgeContext, stopped?: () => boolean): Promise<unknown> {
  return inPieces(refreshSteps(ctx), stopped)
}

function* refreshSteps(ctx: BridgeContext): Steps<MemoryIndexInfoT | undefined> {
  try {
    if (ctx.config.config.dev?.note_lookup === false || process.env.TALOS_MEMORY_REFLEX_OFF === '1') return undefined
    const s = scopeFor(ctx, null)
    if (!s) {
      dropIndexIfMemoryOff(ctx)
      return undefined
    }
    const path = gazetteerPath(s.agentDir, process.env)
    if (existsSync(join(dirname(path), KILL_NAME))) syncOffMarker(ctx) // ours from a Memory-off time is lifted now
    if (existsSync(join(dirname(path), KILL_NAME))) return undefined
    const gaz = yield* ensureIndex(ctx, s, path, 'refresh')
    if (s.scope.roots.length === 0) return undefined
    if (!gaz) return { state: 'missing', notes: 0 }
    const notes = gaz.notes.filter((n) => rootOf(s.scope, n.p)).length
    return { state: notes > 0 ? 'ok' : 'empty', notes }
  } catch {
    return undefined // best effort
  }
}

/** Forgets what this process knows about index builds (tests). */
export function forgetIndexState(): void {
  checks.clear()
  runs.clear()
  inMemory.clear()
  problems.clear()
  logged.clear()
}

/**
 * The pointers for one owner message, read by the session `lane` (session-lane.ts), or none: any off switch, a missing or stale gazetteer, no readable note, or any error at
 * all gives []. Never throws and never logs the text.
 */
export function lookupNotes(ctx: BridgeContext, text: string, lane = MAIN_LANE): NotePointer[] {
  try {
    if (ctx.config.config.dev?.note_lookup === false) return []
    const thread = threadOfLane(lane)
    // A project disables the unscoped hook at launch. Only its own bridge may still look up shareable notes.
    if (
      process.env.TALOS_MEMORY_REFLEX_OFF === '1' &&
      !(
        thread &&
        thread === ctx.worker?.thread &&
        process.env.TALOS_PROJECT_POINTERS === thread &&
        projectOf(ctx.config.thread(thread))?.lookup
      )
    )
      return []
    const s = scopeFor(ctx, thread, 'pointers')
    if (!s) {
      dropIndexIfMemoryOff(ctx)
      return []
    }
    const path = gazetteerPath(s.agentDir, process.env)
    if (existsSync(join(dirname(path), KILL_NAME))) syncOffMarker(ctx)
    if (existsSync(join(dirname(path), KILL_NAME))) return []
    const gaz = atOnce(ensureIndex(ctx, s, path, 'lookup'))
    // the path is named from this agent folder (gazetteerPath), so the file is this folder's own
    if (!gaz) return []
    const sent = sentFor(ctx, dirname(path), thread !== null && THREAD_ID.test(thread) ? lane : MAIN_LANE)
    const out = notesFor(text, { gaz, scope: s.scope, seen: sent.set })
    if (out.length) {
      sent.ts = ctx.clock.now()
      if (saveList(sent.file, { sent: [...sent.set].sort(), ts: sent.ts })) sent.wrote = true
    }
    flagCorrection(text, gaz, s.scope, sent, ctx.clock.now())
    return out
  } catch {
    return []
  }
}
