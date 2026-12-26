// The bridge's own name index (issue 2057). The kit's hook builds `gazetteer.json` from the kit's wiki/ folder; an agent folder
// without the kit hooks, or one whose notes sit in other memory roots, never got one, so no message ever brought up a note. This
// module builds the same file (the kit's `format` 4, kit/scripts/wiki-gazetteer.py) from the memory roots the owner set in Talos:
// the files come through the memory browser's scope (denylist, include and exclude globs, `.talos-private` marks, link rules), and
// the privacy rule is the kit's (kit/hooks/_talos_noteprivacy.py), ported (note-privacy.ts), not a stricter one of its own: an
// unreadable mark stays hidden exactly where the kit hides it, and no ordinary note is hidden that the kit shows.
// test/memory-privacy-parity.test.ts runs the kit's builder over the kit's own corpora and the fx2047 cases to hold it to that.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { judgeNote, READ_LIMIT } from './note-privacy.ts'
import type { Steps } from './pieces.ts'
import { norm } from './reflex-fold.ts'
import { type MemoryScope, readCapped } from './scope.ts'

export const INDEX_FORMAT = 4
const MAX_NOTES = 20000
const NEVER_NOTES = new Set(['index.md', 'README.md'])
const ENTITY_TYPES = new Set([
  'person',
  'org',
  'project',
  'partner',
  'vendor',
  'account',
  'competitor',
  'event',
  'venue',
  'place',
])
const ENTITY_DIRS = new Set(['people', 'partners', 'orgs', 'accounts', 'vendors', 'competitors', 'projects', 'events'])
const IGNORE = ['claude', 'claude code', 'talos', 'me']
/** Words that must never be a one-word name: the kit's list (hooks/_talos_names.py NEVER_SINGLE; a test keeps the two equal). */
export const NEVER_SINGLE = new Set(
  `glossary index readme claude today notes note source sources quotes stat stats meeting meetings monday tuesday wednesday
thursday friday saturday sunday january february march april may june july august september october november december siri alexa
cortana bard gemini grok sonnet opus haiku`.split(/\s+/),
)
const CONNECTORS = new Set(['of', 'the', 'and', 'vs', 'for', 'de', 'van', 'von', 'la', 'di', 'da', 'le', 'du'])

/** True when the note must stay out of the index: the kit builder's own verdict (note-privacy.ts, a port of the kit's rule). */
export function noteHidden(raw: Buffer): boolean {
  return judgeNote(raw).hidden
}

const asStr = (v: string | undefined): string | null => {
  if (v === undefined || /^[>|]/.test(v)) return null // a folded or literal block is not read as a value here
  const s = v
    .replace(/^["']|["']$/g, '')
    .trim()
    .split(/\s+/)
    .join(' ')
  return s || null
}
/**
 * What a note is called and its one line, from its own frontmatter: no title means the file name, no description means none. The index is built
 * with it, and a pointer asks it again about the note as it is then (the kit hook's `text_now`).
 */
export function titleAndDescription(fields: Map<string, string>, path: string): { t: string; d: string } {
  const slug = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '')
  return { t: asStr(fields.get('title')) ?? slug.replace(/-/g, ' '), d: asStr(fields.get('description')) ?? '' }
}
/** The aliases a note names: `aliases: [a, b]`, `aliases: a, b`, or `- item` lines under the key. */
function aliasesOf(fields: Map<string, string>, block: string[]): string[] {
  const parts: string[] = []
  const flat = fields.get('aliases')
  if (flat) {
    const inner = /^\[(.*)\]$/.exec(flat.trim())
    if (inner) parts.push(...(inner[1] as string).split(','))
    else if (!/^[>|]/.test(flat)) parts.push(...flat.split(/[,;|]/))
  } else {
    let on = false
    for (const l of block) {
      if (/^aliases[ \t]*:[ \t]*$/.test(l)) on = true
      else if (on) {
        const m = /^[ \t]*-[ \t]+(.*?)[ \t]*$/.exec(l)
        if (m) parts.push((m[1] as string).replace(/^["']|["']$/g, ''))
        else if (l.trim()) on = false
      }
    }
  }
  const out: string[] = []
  for (const p of parts) {
    const a = asStr(p)
    if (a) out.push(a)
  }
  return out
}

const PAREN_TAIL = /\s*[([].*?[)\]]\s*$/
const HEAD_SPLIT = /\s+[—–-]\s+|:\s+|\s+\|\s+/
const cleanTitle = (t: string) => t.replace(PAREN_TAIL, '').trim()
const headOf = (t: string) => (cleanTitle(t).split(HEAD_SPLIT, 1)[0] ?? '').trim()
function looksLikeName(raw: string): boolean {
  const words = raw
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean)
  if (!words.length || raw.includes('(') || raw.includes(')') || raw.toLowerCase().includes('tbd')) return false
  for (const w of words) {
    if (CONNECTORS.has(w.toLowerCase())) continue
    const c = w[0] as string
    if (!(c !== c.toLowerCase() || /\d/.test(c))) return false
  }
  return true
}

function wordSet(path: string, lowerOnly: boolean): Set<string> {
  const out = new Set<string>()
  try {
    for (const w of readFileSync(path, 'latin1').split('\n')) {
      const t = w.trim()
      if (t && (!lowerOnly || t[0] === (t[0] as string).toLowerCase())) out.add(lowerOnly ? t : t.toLowerCase())
    }
  } catch {
    // no system word list
  }
  return out
}

type Row = { p: string; t: string; d: string; ty: string; e: number; pe: number }
export type BuiltIndex = {
  version: 1
  format: number
  source: 'bridge'
  roots_sig: string
  roots: string[]
  notes_sig: string
  built_ms: number
  built: string
  notes: Row[]
  alias: Record<string, number[]>
  title: Record<string, number[]>
  surname: Record<string, number[]>
  given: Record<string, number[]>
  ordinary: string[]
  caps: string[]
  ignore: string[]
  skipped: { hidden: number; untitled: number; unreadable: number }
}

export type BuildOpts = { now: number; rootsSig: string; configDir?: string; dictionary?: string; propernames?: string }

const rootBase = (p: string) => p.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '')

type Seen = { root: string; path: string; mtimeMs: number; size: number }
/** sha1 of the sorted set of (root, path, mtime, size) of every file the memory scope shows: a copy with an old time, a rename, a delete and a folder that
 * became private (or a denied parent) each change it, which "the newest time" does not. */
export function fingerprintOf(seen: Seen[]): string {
  const h = createHash('sha1')
  for (const x of seen.map((f) => `${f.root}\0${f.path}\0${f.mtimeMs}\0${f.size}`).sort()) h.update(`${x}\n`)
  return h.digest('hex')
}

/** The fingerprint now (a walk of names, times and sizes; no file is read). */
export function* notesFingerprint(scope: MemoryScope): Steps<string> {
  const seen: Seen[] = []
  for (const root of scope.roots)
    for (const f of (yield* scope.walkSteps(root, MAX_NOTES)).files) seen.push({ root: root.id, ...f })
  yield
  return fingerprintOf(seen)
}

/**
 * The note's text with one space in place of every link, path, code span and [[link]] (the kit's `prose_of`,
 * kit/scripts/wiki-gazetteer.py: change both together). From the left, a word with a slash, backslash or dot before its last
 * character goes whole; in any other word a code span or a [[link]] may start, also in the middle, and run on over later words.
 * What follows it in the same word is judged on its own. Each part of the text is looked at a fixed number of times, so one very
 * long word costs no more than ordinary words: this runs on the bridge's only thread.
 */
export function proseOf(text: string): string {
  const word = /\S+/g
  const mark = /`|\[\[/g
  let out = ''
  let copied = 0 // the text before this is in `out` already
  let i = 0
  let end = 0 // where the word at `i` ends; it is known to be no link and no path
  let next = -1 // the first mark at or after `i`
  let bracket = -1 // the first "]" that can close a [[link]]
  while (true) {
    if (i >= end) {
      word.lastIndex = i
      const m = word.exec(text)
      if (!m) return out + text.slice(copied)
      i = m.index
      end = word.lastIndex
      if (/[/\\.]\S/.test(m[0])) {
        out += `${text.slice(copied, i)} `
        copied = i = end
        continue
      }
    }
    if (next < i) {
      mark.lastIndex = i
      next = mark.exec(text)?.index ?? text.length
    }
    if (next >= end) {
      i = end
      continue
    }
    let stop = -1
    if (text[next] === '`') {
      stop = text.indexOf('`', next + 1)
    } else {
      if (bracket < next + 2) {
        bracket = text.indexOf(']', next + 2)
        if (bracket < 0) bracket = text.length
      }
      if (text[bracket + 1] === ']') stop = bracket + 1
    }
    if (stop < 0) {
      i = next + 1 // never closed: an ordinary character
    } else {
      out += `${text.slice(copied, next)} `
      copied = i = stop + 1
    }
  }
}

/** Builds the index from every note. It yields after each note and between its parts, so a caller can do it in pieces (pieces.ts). */
export function* buildIndex(scope: MemoryScope, opts: BuildOpts): Steps<BuiltIndex> {
  const configDir = opts.configDir ?? process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
  const ignore = new Set(IGNORE)
  const notes: Row[] = []
  const alias = new Map<string, number[]>()
  const tit = new Map<string, number[]>()
  const sur = new Map<string, number[]>()
  const giv = new Map<string, number[]>()
  const caps = new Set<string>()
  const skipped = { hidden: 0, untitled: 0, unreadable: 0 }
  const seen = new Set<string>()
  const walked: Seen[] = []
  const bodies: Array<{ text: string }> = []
  const add = (t: Map<string, number[]>, key: string, idx: number) => {
    if (!key) return
    const l = t.get(key) ?? []
    if (!l.includes(idx)) l.push(idx)
    t.set(key, l)
  }
  for (const root of scope.roots) {
    const base = rootBase(root.cfg.path)
    const { files } = yield* scope.walkSteps(root, MAX_NOTES)
    for (const f of files) walked.push({ root: root.id, ...f })
    for (const f of files) {
      yield
      if (notes.length >= MAX_NOTES) break
      const segs = f.path.split('/')
      const name = segs[segs.length - 1] as string
      if (!name.endsWith('.md') || name.startsWith('.') || NEVER_NOTES.has(name)) continue
      if (segs.length === 1 && (name.startsWith('_') || name === 'CLAUDE.md')) continue
      if (segs.slice(0, -1).some((s) => s.startsWith('.') || s.toLowerCase() === 'personal')) continue
      if (segs[0] === 'examples' && segs.length > 1) continue
      const p = !base || base === '.' ? f.path : `${base}/${f.path}`
      if (seen.has(p)) continue
      const o = scope.open(root.id, f.path)
      if (!o) continue
      let raw: Buffer
      try {
        raw = readCapped(o, READ_LIMIT + 1)
      } catch {
        skipped.unreadable++
        continue
      } finally {
        o.close()
      }
      const facts = judgeNote(raw)
      if (facts.hidden) {
        skipped.hidden++
        continue
      }
      seen.add(p)
      const fields = facts.fields
      const slug = name.slice(0, -3)
      const { t: title, d: desc } = titleAndDescription(fields, name)
      const ntype = (asStr(fields.get('type')) ?? '').toLowerCase()
      const top = segs.length > 1 ? (segs[0] as string) : ''
      const dirs = segs.slice(0, -1)
      const isPerson = ntype === 'person' || dirs.includes('people')
      const entity = isPerson || ENTITY_TYPES.has(ntype) || dirs.some((d) => ENTITY_DIRS.has(d))
      const idx = notes.length
      notes.push({ p, t: title, d: desc, ty: ntype || top || 'note', e: entity ? 1 : 0, pe: isPerson ? 1 : 0 })
      bodies.push({ text: raw.toString('utf8') })
      for (const a of aliasesOf(fields, facts.block)) add(alias, norm(a), idx)
      add(tit, norm(title), idx)
      add(tit, norm(cleanTitle(title)), idx)
      if (entity) {
        add(tit, norm(headOf(title)), idx)
        const hw = headOf(title).split(/\s+/).filter(Boolean)
        if (
          hw.length === 1 &&
          (hw[0] as string).length > 1 &&
          hw[0] === (hw[0] as string).toUpperCase() &&
          /[A-Z]/.test(hw[0] as string)
        )
          caps.add(norm(hw[0] as string))
      }
      add(tit, norm(slug.replace(/-/g, ' ')), idx)
      if (isPerson && looksLikeName(entity ? headOf(title) : cleanTitle(title))) {
        const name2 = entity ? norm(headOf(title)) : norm(cleanTitle(title))
        const toks = name2.split(' ').filter(Boolean)
        if (toks.length >= 2) {
          if ((toks[toks.length - 1] as string).length >= 3) add(sur, toks[toks.length - 1] as string, idx)
          add(giv, toks[0] as string, idx)
        } else if (toks.length === 1) add(giv, toks[0] as string, idx)
      }
    }
  }
  // the owner's own name never matches (title of me.md, whole and word by word) and neither does anything in reflex-ignore.txt
  const meIdx = notes.findIndex((n) => /(^|\/)me\.md$/.test(n.p))
  if (meIdx >= 0) {
    const full = norm(cleanTitle((notes[meIdx] as Row).t))
    if (full) {
      ignore.add(full)
      for (const w of full.split(' ')) if (w.length >= 2) ignore.add(w)
    }
  }
  try {
    for (const line of readFileSync(join(configDir, 'talos', 'reflex-ignore.txt'), 'utf8').split(/\r?\n/)) {
      const t = line.trim()
      if (t && !t.startsWith('#')) ignore.add(norm(t))
    }
  } catch {
    // none
  }
  const prune = (table: Map<string, number[]>, singleOk: (i: number[]) => boolean, minlen = 3) => {
    for (const k of [...table.keys()]) {
      const toks = k.split(' ')
      if (!k || k.length < minlen || ignore.has(k)) table.delete(k)
      else if (toks.length === 1 && (NEVER_SINGLE.has(k) || /^\d+$/.test(k))) table.delete(k)
      else if (toks.length === 1 && !singleOk(table.get(k) as number[])) table.delete(k)
      else if (toks.every((t) => CONNECTORS.has(t))) table.delete(k)
    }
  }
  const entOnly = (idxs: number[]) => idxs.some((i) => (notes[i] as Row).e === 1)
  prune(alias, () => true, 2)
  yield
  for (const k of [...tit.keys()]) {
    if (k.split(' ').length === 1 && !(tit.get(k) as number[]).every((i) => (notes[i] as Row).e === 1)) {
      const keep = (tit.get(k) as number[]).filter((i) => (notes[i] as Row).e === 1)
      if (keep.length) tit.set(k, keep)
      else tit.delete(k)
    }
  }
  yield
  prune(tit, entOnly)
  yield
  prune(sur, () => true)
  for (const k of [...giv.keys()]) if (ignore.has(k) || k.length < 2) giv.delete(k)
  // single words that are also ordinary English: the system dictionary and how this corpus uses the word
  const singles = new Set<string>()
  for (const t of [tit, sur, alias]) for (const k of t.keys()) if (!k.includes(' ')) singles.add(k)
  yield
  const dictionary = wordSet(opts.dictionary ?? '/usr/share/dict/words', true)
  const tot = new Map<string, number>()
  const low = new Map<string, number>()
  for (const b of bodies) {
    yield
    let text = b.text
    const m = /^﻿?---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text)
    if (m) text = text.slice(m[0].length)
    text = proseOf(text)
    for (const w of text.match(/[A-Za-z][A-Za-z'’]*/g) ?? []) {
      const k = norm(w)
      if (singles.has(k)) {
        tot.set(k, (tot.get(k) ?? 0) + 1)
        if (w === w.toLowerCase()) low.set(k, (low.get(k) ?? 0) + 1)
      }
    }
  }
  yield
  const ordinary = new Set<string>()
  for (const k of singles) {
    const t = tot.get(k) ?? 0
    const l = low.get(k) ?? 0
    const ratio = t ? l / t : 0
    const inDict = dictionary.has(k)
    if (inDict && (t < 4 || ratio >= 0.5 || k.length <= 4)) ordinary.add(k)
    else if (!inDict && l >= 12 && ratio >= 0.8) ordinary.add(k)
  }
  const first = wordSet(opts.propernames ?? '/usr/share/dict/propernames', false)
  for (const k of [...sur.keys()]) if (first.has(k) || ordinary.has(k)) sur.delete(k)
  const obj = (m: Map<string, number[]>) => Object.fromEntries(m)
  yield
  const notesSig = fingerprintOf(walked)
  yield
  return {
    version: 1,
    format: INDEX_FORMAT,
    source: 'bridge',
    roots_sig: opts.rootsSig,
    // the root folders (relative to the agent folder) the notes came from: the kit hook points only at a note under one of them
    roots: [...new Set(scope.roots.map((r) => rootBase(r.cfg.path) || '.'))],
    notes_sig: notesSig,
    built_ms: opts.now,
    built: new Date(opts.now).toISOString().slice(0, 19),
    notes,
    alias: obj(alias),
    title: obj(tit),
    surname: obj(sur),
    given: obj(giv),
    ordinary: [...ordinary].sort(),
    caps: [...caps].sort(),
    ignore: [...ignore].sort(),
    skipped,
  }
}
