// Wiki links. The body is NEVER rewritten: [[Title]], [[Title|words]], ![[embed]] stay exactly as written and the server
// resolves them when a reader opens the page. This module only finds the links and works out, for the dry run and for the
// {from, to} list, which note each one would reach: by title, then alias, then file name (case-insensitive, NFC).
import { NOTE_EXT, bump, fold, cmp, type Counts } from './common.ts';
import { cleanLine } from './parse.ts';

const MAX_LINE = 20_000;
const MAX_TARGET = 300;
const LINK_RE = /(!?)\[\[([^\[\]\n]{1,300}?)\]\]/g;

export interface ExtractedLinks { targets: Map<string, number>; embeds: number; headingOnly: number }

function maskInlineCode(line: string): string {
  if (!line.includes('`')) return line;
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') { out += line[i++]; continue; }
    let j = i;
    while (line[j] === '`') j++;
    const len = j - i;
    let k = j;
    let close = -1;
    while (k < line.length) {
      if (line[k] !== '`') { k++; continue; }
      let m = k;
      while (line[m] === '`') m++;
      if (m - k === len) { close = k; break; }
      k = m;
    }
    if (close < 0) { out += line.slice(i, j); i = j; continue; }
    out += ' '.repeat(close + len - i);
    i = close + len;
  }
  return out;
}

/** Link targets in a body (folded), with how often each appears. Code fences and inline code are left alone. */
export function extractLinks(body: string, counts?: Counts): ExtractedLinks {
  const targets = new Map<string, number>();
  let embeds = 0;
  let headingOnly = 0;
  let fence: { ch: string; len: number } | null = null;
  for (const raw of body.split('\n')) {
    if (fence) {
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(raw);
      if (m && m[1][0] === fence.ch && m[1].length >= fence.len) fence = null;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(raw);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) { fence = { ch: open[1][0], len: open[1].length }; continue; }
    const line = maskInlineCode(raw.length > MAX_LINE ? raw.slice(0, MAX_LINE) : raw);
    if (!line.includes('[[')) continue;
    for (const m of line.matchAll(LINK_RE)) {
      if (m.index > 0 && line[m.index - 1] === '\\') continue;
      if (m[1] === '!') { embeds++; continue; }
      let t = m[2].replace(/\\\|/g, '|');
      const pipe = t.indexOf('|');
      if (pipe >= 0) t = t.slice(0, pipe);
      const hash = t.indexOf('#');
      if (hash >= 0) t = t.slice(0, hash);
      t = fold(t.replace(NOTE_EXT, ''));
      if (t === '') { headingOnly++; continue; }
      if (t.length > MAX_TARGET) continue;
      targets.set(t, (targets.get(t) ?? 0) + 1);
    }
  }
  if (counts) { bump(counts, 'embeds', embeds); bump(counts, 'links_heading_only', headingOnly); }
  return { targets, embeds, headingOnly };
}

// ------------------------------------------------------------------ resolving
export interface NoteRef { key: string; title: string; aliases: string[]; stem: string }
export interface RefusedRef { key: string; stem: string; title?: string; aliases: string[] }
export type Resolution =
  | { kind: 'title' | 'alias' | 'filename' | 'path'; to: string }
  | { kind: 'ambiguous' | 'unresolved' | 'refused' };

type Index = Map<string, Set<string>>;
const put = (m: Index, name: string, key: string): void => {
  if (name === '') return;
  const s = m.get(name);
  if (s) s.add(key); else m.set(name, new Set([key]));
};
const pathSuffixes = (key: string): string[] => {
  const segs = fold(key.replace(NOTE_EXT, '')).split('/');
  const out: string[] = [];
  for (let i = 0; i <= segs.length - 2; i++) out.push(segs.slice(i).join('/'));
  return out;
};

export class LinkIndex {
  private title: Index = new Map();
  private alias: Index = new Map();
  private stem: Index = new Map();
  private path: Index = new Map();
  private refused = new Set<string>();

  constructor(notes: NoteRef[], refused: RefusedRef[]) {
    for (const n of notes) {
      put(this.title, fold(n.title), n.key);
      for (const a of n.aliases) put(this.alias, fold(a), n.key);
      put(this.stem, fold(n.stem), n.key);
      for (const s of pathSuffixes(n.key)) put(this.path, s, n.key);
    }
    for (const r of refused) {
      this.refused.add(fold(r.stem));
      if (r.title) this.refused.add(fold(r.title));
      for (const a of r.aliases) this.refused.add(fold(a));
      for (const s of pathSuffixes(r.key)) this.refused.add(s);
    }
  }

  /** `target` is a folded link target. An ambiguous name is never guessed. */
  resolve(target: string): Resolution {
    const t = fold(target);
    const levels: [Index, 'title' | 'alias' | 'filename' | 'path'][] = [[this.title, 'title'], [this.alias, 'alias'],
      t.includes('/') ? [this.path, 'path'] : [this.stem, 'filename']];
    for (const [idx, kind] of levels) {
      const hit = idx.get(t);
      if (!hit) continue;
      if (hit.size > 1) return { kind: 'ambiguous' };
      return { kind, to: [...hit][0] };
    }
    return this.refused.has(t) ? { kind: 'refused' } : { kind: 'unresolved' };
  }
}

/**
 * For the server, which may know only titles and aliases: the file name, as an extra alias, so [[file-name]] links still
 * work. Added only when it differs from the title, is not already an alias, and is not a title, alias or file name of
 * another note (that would make a name ambiguous that was not). Returns {note key -> alias to add}.
 */
export function fileNameAliases(notes: NoteRef[], counts: Counts, enabled = true): Map<string, string> {
  const out = new Map<string, string>();
  if (!enabled) return out;
  const owners = new Map<string, Set<string>>();
  const stems = new Map<string, number>();
  for (const n of notes) {
    for (const name of [n.title, ...n.aliases]) { const s = owners.get(fold(name)); if (s) s.add(n.key); else owners.set(fold(name), new Set([n.key])); }
    stems.set(fold(cleanLine(n.stem)), (stems.get(fold(cleanLine(n.stem))) ?? 0) + 1);
  }
  for (const n of [...notes].sort((a, b) => cmp(a.key, b.key))) {
    const alias = cleanLine(n.stem);
    const f = fold(alias);
    if (f === '' || f === fold(n.title) || n.aliases.some((a) => fold(a) === f)) continue;
    const other = [...(owners.get(f) ?? [])].some((k) => k !== n.key);
    if (other || (stems.get(f) ?? 0) > 1) { bump(counts, 'filename_aliases_skipped'); continue; }
    out.set(n.key, alias);
    bump(counts, 'filename_aliases_added');
  }
  return out;
}
