// One Markdown note -> title, aliases, dates, body. The frontmatter reader is a small, safe subset of YAML written for
// this job: strings (plain, 'single', "double"), inline and block lists, dates. Everything else is kept out and
// counted. It never evaluates anything, never throws on content, and stores keys in a Map so __proto__ is just a name.
import { bump, fold, stemOf, type CountKey, type Counts } from './common.ts';

export interface ParseMeta { fileName: string; mtimeMs: number; birthtimeMs: number; now: number }
export interface ParsedNote {
  title: string;
  aliases: string[];
  /** Dates from the frontmatter only (null when absent or not usable). Not part of the content hash. */
  fmCreated: string | null;
  fmUpdated: string | null;
  /** Final dates: frontmatter, else file times; never in the future; created <= updated. */
  created: string;
  updated: string;
  /** Exactly the text after the frontmatter: not trimmed, no heading removed, line endings kept. */
  body: string;
  /** frontmatter says person/people/project (type or tags). For a suggestion count only. */
  peopleProject: boolean;
  /** YYYY-MM-DD for the page's checked_date (insert only), or null when unknown. */
  checkedDate: string | null;
  /** From the header's description (one line, at most 300 characters), or null. */
  oneLine: string | null;
  /** From stale_after: a clean day, or null. */
  staleAfter: string | null;
  /** From source (one line, at most 120 characters), or null. */
  source: string | null;
  /** From source_date or sourced: a clean day, or null. */
  sourceDate: string | null;
  /** status superseded/archived, or a non-empty superseded_by. */
  superseded: boolean;
}

type Val = { kind: 'str'; v: string; quoted: boolean } | { kind: 'list'; v: string[] };

const MAX_TITLE = 200;
const MAX_ALIASES = 20;
const DANGEROUS = new Set(['__proto__', 'constructor', 'prototype']);
const KEY_LINE = /^([A-Za-z0-9_][^:]*?)[ \t]*:(?:[ \t]+(.*))?$/;
const BIDI_ZW = /[​-‏‪-‮⁠-⁤⁦-⁩﻿­]/g;

/** One line of safe display text: NFC, control and bidi/zero-width characters out, whitespace collapsed. */
export function cleanLine(s: string): string {
  return s.normalize('NFC').replace(BIDI_ZW, '').replace(/[\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

// ------------------------------------------------------------------ scalars
function unquoteDouble(s: string): string | null {
  // s starts with ". Returns the decoded text, or null if it never closes or has an escape we do not know.
  let out = '';
  for (let i = 1; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') return /^[ \t]*(#.*)?$/.test(s.slice(i + 1)) ? out : null;
    if (ch !== '\\') { out += ch; continue; }
    const nx = s[++i];
    const simple: Record<string, string> = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', 0: '\0', ' ': ' ' };
    if (nx !== undefined && nx in simple) out += simple[nx];
    else if (nx === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)); i += 4; }
    else if (nx === 'x' && /^[0-9a-fA-F]{2}$/.test(s.slice(i + 1, i + 3))) { out += String.fromCharCode(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else return null;
  }
  return null;
}

function unquoteSingle(s: string): string | null {
  let out = '';
  for (let i = 1; i < s.length; i++) {
    if (s[i] !== "'") { out += s[i]; continue; }
    if (s[i + 1] === "'") { out += "'"; i++; continue; }
    return /^[ \t]*(#.*)?$/.test(s.slice(i + 1)) ? out : null;
  }
  return null;
}

/** One scalar (not a list). null = not understood. */
function scalar(raw: string): { v: string; quoted: boolean } | null {
  const s = raw.trim();
  if (s === '') return { v: '', quoted: false };
  if (s[0] === '"') { const v = unquoteDouble(s); return v === null ? null : { v, quoted: true }; }
  if (s[0] === "'") { const v = unquoteSingle(s); return v === null ? null : { v, quoted: true }; }
  if ('[{|>&*!@`%'.includes(s[0])) return null;
  const plain = s.replace(/[ \t]+#.*$/, '').trim();
  if (/(^|[ \t]):([ \t]|$)/.test(plain)) return null; // looks like a nested map
  if (plain === '~' || plain === 'null') return { v: '', quoted: false };
  return { v: plain, quoted: false };
}

function inlineList(s: string): string[] | null {
  const t = s.trim().replace(/[ \t]+#.*$/, '');
  if (!t.startsWith('[') || !t.endsWith(']')) return null;
  const inner = t.slice(1, -1);
  const items: string[] = [];
  let cur = '';
  let q: string | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"') { cur += inner[++i] ?? ''; continue; }
      if (ch === q) { if (q === "'" && inner[i + 1] === "'") { cur += "'"; i++; continue; } q = null; }
    } else if (ch === '"' || ch === "'") { q = ch; cur += ch; }
    else if (ch === ',') { items.push(cur); cur = ''; }
    else if (ch === '[' || ch === ']' || ch === '{' || ch === '}') return null;
    else cur += ch;
  }
  if (q) return null;
  if (cur.trim() !== '' || items.length > 0) items.push(cur);
  const out: string[] = [];
  for (const it of items) {
    const sc = scalar(it);
    if (sc === null) return null;
    out.push(sc.v);
  }
  return out;
}

// ------------------------------------------------------------------ frontmatter
/** A value that is only wiki links: [[A]], [[A|alias]], [[A#h]], separated by commas or spaces. */
const LINKS_ONLY = /^(?:\[\[[^[\]\r\n]{1,300}\]\][ \t,;]*)+$/;
const LINK_G = /\[\[[^[\]\r\n]{1,300}\]\]/g;
// Keys that never become a link line: the ones whose value goes into a page field, and tags (not imported).
const LINK_TEXT_KEYS = new Set(['title', 'aliases', 'alias', 'description', 'source', 'created', 'date', 'updated', 'modified', 'stale_after', 'source_date', 'sourced', 'tags', 'tag']);
// Decoded text that must not go into a body line: control characters (a tab is a separator), line and paragraph separators, bidi controls.
const ODD_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * Header keys whose value is only wiki links: one body line each, "<key as written>: [[A]], [[B]]", in header order. A value that
 * mixes links with other text (or a list with a non-link item) is `mixed`: the header then stays in the body.
 */
function headerLinks(fm: Map<string, Val>, keyNames: Map<string, string>): { lines: string[]; keys: Set<string>; mixed: boolean } {
  const out = { lines: [] as string[], keys: new Set<string>(), mixed: false };
  for (const [k, v] of fm) {
    if (LINK_TEXT_KEYS.has(k)) continue;
    const strs = v.kind === 'str' ? [v.v] : v.v;
    if (!strs.some((x) => x.includes('[['))) continue;
    if (strs.some((x) => ODD_CHARS.test(x))) { out.mixed = true; continue; }
    if (strs.every((x) => LINKS_ONLY.test(x.trim()))) { out.keys.add(k); out.lines.push(`${keyNames.get(k) ?? k}: ${strs.flatMap((x) => x.match(LINK_G)!).join(', ')}`); }
    else out.mixed = true;
  }
  return out;
}

/** What an unreadable header part looked like, for the dry run's counts. */
function otherCauses(h: { rest?: string; cont?: string[]; line?: string; item?: string; duplicate?: boolean }): string[] {
  const out: string[] = [];
  if (h.duplicate) out.push('duplicate_key');
  if (h.cont?.some((l) => /^[ ]*\t/.test(l)) || (h.line !== undefined && /^[ ]*\t/.test(h.line))) out.push('tab');
  if (h.cont?.some((l) => /^[ \t]+[^\s:#-][^:]*:\S/.test(l)) || (h.line !== undefined && /^[ \t]*[A-Za-z_][\w-]*:\S/.test(h.line))) out.push('no_space_after_colon');
  const v = h.item ?? h.rest;
  if (v !== undefined && v !== '' && out.length === 0) {
    if (v.includes('[[')) out.push('wikilink');
    else if (v.startsWith('{')) out.push('flow_map');
    else if (/^[&*!@`%]/.test(v)) out.push('special_start');
    else if (!/^["'[|>]/.test(v) && /(^|[ \t]):([ \t]|$)/.test(v)) out.push('colon_in_value');
    else if (h.line === undefined && h.cont === undefined) out.push('misc');
  }
  if (h.line !== undefined && out.length === 0) out.push('unreadable_line');
  return out;
}

function readFrontmatter(lines: string[], counts: Counts, causes: Set<string>, keyNames: Map<string, string>): Map<string, Val> {
  const map = new Map<string, Val>();
  /** One unreadable thing. `primary` is why the header stays; for 'other', the sub-causes name what it was (see otherCauses). */
  const unknown = (primary: 'other' | 'nested_map' | 'block_scalar', hint: { rest?: string; cont?: string[]; line?: string; item?: string; duplicate?: boolean } = {}): void => {
    bump(counts, 'fm_unknown');
    causes.add(primary);
    const subs = otherCauses(hint);
    if (primary === 'other') for (const c of subs.length ? subs : ['misc']) causes.add(c);
    else for (const c of subs) if (c === 'tab' || c === 'no_space_after_colon') causes.add(c);
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '' || /^[ \t]*#/.test(line)) { i++; continue; }
    const m = KEY_LINE.exec(line);
    if (!m) { unknown('other', { line }); i++; continue; }
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === '' || /^[ \t]/.test(lines[j]) || /^-([ \t]|$)/.test(lines[j]))) j++;
    const cont = lines.slice(i + 1, j).filter((l) => l.trim() !== '' && !/^[ \t]*#/.test(l));
    i = j;
    const key = m[1].trim().toLowerCase();
    const rest = (m[2] ?? '').trim();
    if (!keyNames.has(key)) keyNames.set(key, m[1].trim());
    if (DANGEROUS.has(key) || map.has(key)) { unknown('other', { duplicate: true }); continue; }
    if (rest === '' || rest.startsWith('#')) {
      if (cont.length === 0) { map.set(key, { kind: 'str', v: '', quoted: false }); continue; }
      const items: string[] = [];
      let ok = true;
      for (const l of cont) {
        const im = /^[ \t]*-[ \t]+(.*)$/.exec(l);
        const sc = im ? (LINKS_ONLY.test(im[1].trim()) ? { v: im[1].trim(), quoted: false } : scalar(im[1])) : null;
        if (!sc) { ok = false; break; }
        items.push(sc.v);
      }
      if (!ok) {
        const nested = cont.some((l) => !/^[ \t]*-[ \t]+/.test(l));
        const badItem = nested ? undefined : cont.map((l) => /^[ \t]*-[ \t]+(.*)$/.exec(l)![1]).find((x) => !LINKS_ONLY.test(x.trim()) && scalar(x) === null);
        unknown(nested ? 'nested_map' : 'other', { cont, item: badItem });
        continue;
      }
      map.set(key, { kind: 'list', v: items });
      continue;
    }
    if (cont.length > 0) { unknown(/^[|>][-+]?\d*$/.test(rest) ? 'block_scalar' : 'other', { cont }); continue; }
    if (rest.startsWith('[')) {
      const list = inlineList(rest);
      if (list !== null) map.set(key, { kind: 'list', v: list });
      else if (LINKS_ONLY.test(rest.replace(/[ \t]+#.*$/, '').trim())) map.set(key, { kind: 'str', v: rest.replace(/[ \t]+#.*$/, '').trim(), quoted: false }); // [[A]], [[B]]
      else if (key === 'superseded_by') map.set(key, { kind: 'str', v: rest.replace(/[ \t]+#.*$/, '').trim(), quoted: false }); // [[New note]], [[A]], [[B]]
      else unknown('other', { rest });
      continue;
    }
    const sc = scalar(rest);
    if (sc === null) unknown(/^[|>]/.test(rest) ? 'block_scalar' : 'other', { rest }); else map.set(key, { kind: 'str', ...sc });
  }
  return map;
}

interface Line { text: string; end: number } // end = index just after this line's terminator
function splitLines(t: string): Line[] {
  const out: Line[] = [];
  const re = /\r\n|\n|\r/g;
  let start = 0;
  for (let m = re.exec(t); m; m = re.exec(t)) { out.push({ text: t.slice(start, m.index), end: m.index + m[0].length }); start = m.index + m[0].length; }
  out.push({ text: t.slice(start), end: t.length });
  return out;
}

/**
 * What to do with header keys we do not read. true: a cleanly formed header comes off the body and its unread keys are dropped
 * and counted. false: the header stays in the body unless every key in it is one we read (a "Details list" could replace this).
 */
export const DROP_UNREAD_KEYS = true;

const UNREAD_VALUE_MAX = 200; // an unread key with a longer value is prose, not a header
const ONE_LINE_MAX = 280; // a description up to this is the one line; a longer one goes into the body, the one line is its first sentence
const SOURCE_LABEL_MAX = 120; // a longer source is shortened in the label and given in full in the body
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The first `max` characters at a word boundary, with an ellipsis (the result is at most `max` characters); the text itself if it fits. */
export function cutAtWord(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  const head = chars.slice(0, max - 1).join('');
  const sp = head.search(/\s\S*$/);
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}\u2026`;
}

/** One line from a description: all of it if it fits, else its first sentence (cut at a word boundary only if that is too long). */
function oneLineOf(line: string): string {
  if ([...line].length <= ONE_LINE_MAX) return line;
  const sentence = /^.+?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  return cutAtWord(sentence, ONE_LINE_MAX);
}

interface Mapped { bad: string[]; ok: boolean; oneLine: string | null; descToBody: string | null; staleAfter: string | null; source: string | null; sourceToBody: boolean; sourceDate: string | null; superseded: boolean }
const NONE = /^(?:none|false|no|n\/a|-|null|~)$/i;

/**
 * The header keys that map onto page fields. ok = false when a value of a mapped key is malformed or the keys disagree (the block
 * then stays in the body). Nothing is cut: a description over 280 characters gives a first-sentence one line and goes in full to the
 * body (`descToBody`); a source over 120 is shortened in the label and goes in full to the body (`sourceToBody`).
 */
function readMapped(fm: Map<string, Val>): Mapped {
  const out: Mapped = { bad: [], ok: true, oneLine: null, descToBody: null, staleAfter: null, source: null, sourceToBody: false, sourceDate: null, superseded: false };
  const str = (k: string): string | null | 'bad' => { const v = fm.get(k); if (!v) return null; return v.kind === 'str' ? v.v : 'bad'; };
  const fail = (k: string): void => { out.ok = false; out.bad.push(k); };
  const d = str('description');
  if (d === 'bad') fail('description');
  else if (d !== null && cleanLine(d) !== '') {
    const line = cleanLine(d);
    out.oneLine = oneLineOf(line);
    if ([...line].length > ONE_LINE_MAX) out.descToBody = d.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  }
  const so = str('source');
  if (so === 'bad') fail('source');
  else if (so !== null && cleanLine(so) !== '') { out.source = cleanLine(so); out.sourceToBody = [...out.source].length > SOURCE_LABEL_MAX; }
  const day = (k: string): string | null | 'bad' => { const v = str(k); if (v === null || v === 'bad') return v; if (v.trim() === '') return null; const ms = parseDateMs(v); return ms === null ? 'bad' : dayOf(ms); };
  const sa = day('stale_after'); if (sa === 'bad') fail('stale_after'); else out.staleAfter = sa;
  for (const k of ['source_date', 'sourced']) {
    const v = day(k);
    if (v === 'bad') fail('source_date');
    else if (v !== null) { if (out.sourceDate !== null && out.sourceDate !== v) fail('source_date'); else out.sourceDate = v; } // both present and different: keep
  }
  const st = str('status'); if (st === 'bad') fail('status'); else if (st !== null && /^(?:superseded|archived)$/i.test(st.trim())) out.superseded = true;
  const sb = fm.get('superseded_by');
  if (sb?.kind === 'str') { const t = cleanLine(sb.v); if (t !== '' && !NONE.test(t)) out.superseded = true; }
  else if (sb?.kind === 'list' && sb.v.some((x) => { const t = cleanLine(x); return t !== '' && !NONE.test(t); })) out.superseded = true;
  return out;
}

/**
 * A # that starts a comment: a line that begins with one, or one after whitespace in the value. Quotes are skipped only when the
 * value itself starts with one (so `title: "T" # note` is a comment and `title: "T # one"` is not).
 */
function hasComment(l: string): boolean {
  const t = l.trim();
  if (t.startsWith('#')) return true;
  let v = t.replace(/^-[ \t]+/, '');
  const km = /^[^\s:"'][^:]*:(?:[ \t]+|$)/.exec(v);
  if (km) v = v.slice(km[0].length);
  const q = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/.exec(v);
  if (q) v = v.slice(q[0].length);
  return /(^|[ \t])#/.test(v);
}

/**
 * Splits the frontmatter off. It is frontmatter only if the first line is ---, a closing --- or ... exists, every line in
 * between is YAML-shaped, and the first thing in it is a key line (not a list item, heading or prose). `after` is the exact
 * text below the block (the whole text when there is no block). `body` is `after` only when the block is one we read
 * completely; otherwise the whole file stays as the body, so no line is lost.
 */
function splitFrontmatter(text: string, lines: Line[], counts: Counts, now: number): { fm: Map<string, Val>; body: string; after: string; complete: boolean; links: { lines: string[]; keys: Set<string> } } {
  const whole = { fm: new Map<string, Val>(), body: text, after: text, complete: false, links: { lines: [] as string[], keys: new Set<string>() } };
  if (lines[0].text.trimEnd() !== '---') return whole;
  let end = -1;
  for (let i = 1; i < lines.length; i++) { const t = lines[i].text.trimEnd(); if (t === '---' || t === '...') { end = i; break; } }
  if (end < 0) { bump(counts, 'fm_rejected'); return whole; }
  const block = lines.slice(1, end).map((l) => l.text);
  const first = block.find((l) => l.trim() !== '');
  // A frontmatter line over 2000 characters is not something we read (and keeps the line patterns cheap): not frontmatter.
  const yamlish = block.every((l) => l.length <= 2000 && (l.trim() === '' || /^[ \t#]/.test(l) || /^-([ \t]|$)/.test(l) || KEY_LINE.test(l)));
  if (!yamlish || first === undefined || !KEY_LINE.test(first)) { bump(counts, 'fm_rejected'); return whole; }
  const after = text.slice(lines[end].end);
  const unknownBefore = counts.fm_unknown;
  const causes = new Set<string>();
  const keyNames = new Map<string, string>();
  const fm = readFrontmatter(block, counts, causes, keyNames);
  const links = headerLinks(fm, keyNames);
  // The block comes off the body only if it is cleanly formed: nothing unknown, no comments, dates that parse and are not in
  // the future, a title that is not a list, well-formed values for the keys we map (see DROP_UNREAD_KEYS for the rest).
  // Otherwise the whole file stays (title, aliases and dates are still taken from what we did understand).
  const dateOk = (k: string): boolean => { const v = fm.get(k); if (!v) return true; if (v.kind !== 'str') return false; if (v.v === '') return true; const ms = parseDateMs(v.v); return ms !== null && ms <= now; };
  const mapped = readMapped(fm);
  const keys = [...fm.keys()];
  const hasKnown = keys.some((k) => KNOWN.has(k));
  const identifiers = keys.every((k) => /^[A-Za-z][\w-]*$/.test(k));
  const prose = [...fm.entries()].some(([k, v]) => !KNOWN.has(k) && !links.keys.has(k) && (v.kind === 'str' ? v.v.length : v.v.join(' ').length) > UNREAD_VALUE_MAX);
  const complete = counts.fm_unknown === unknownBefore && fm.size > 0 && (DROP_UNREAD_KEYS ? hasKnown && identifiers && !prose : keys.every((k) => KNOWN.has(k)))
    && !block.some(hasComment) && ['created', 'date', 'updated', 'modified'].every(dateOk) && fm.get('title')?.kind !== 'list' && mapped.ok && !links.mixed;
  if (!complete) {
    bump(counts, 'fm_kept_in_body');
    // why it stayed: each cause is counted once per note (fm_unknown above counts the unreadable lines themselves)
    if (block.some(hasComment)) causes.add('comment');
    if (fm.get('title')?.kind === 'list') causes.add('list_title');
    if (!['created', 'date', 'updated', 'modified'].every(dateOk)) causes.add('bad_date');
    if (!mapped.ok) { causes.add('other'); for (const k of mapped.bad) causes.add(`mapped_${k}`); }
    if (links.mixed) { causes.add('other'); causes.add('wikilink'); }
    if (DROP_UNREAD_KEYS && fm.size > 0) {
      if (!hasKnown) causes.add('no_known_key');
      if (!identifiers) causes.add('odd_key');
      if (prose) causes.add('long_unread');
    }
    const key: Record<string, CountKey> = { comment: 'fm_unknown_comment', nested_map: 'fm_unknown_nested_map', block_scalar: 'fm_unknown_block_scalar', list_title: 'fm_unknown_list_title',
      bad_date: 'fm_unknown_bad_date', other: 'fm_unknown_other', no_known_key: 'fm_kept_no_known_key', odd_key: 'fm_kept_odd_key', long_unread: 'fm_kept_long_unread',
      unreadable_line: 'fm_other_unreadable_line', duplicate_key: 'fm_other_duplicate_key', mapped_description: 'fm_other_mapped_description', mapped_source: 'fm_other_mapped_source',
      mapped_stale_after: 'fm_other_mapped_stale_after', mapped_source_date: 'fm_other_mapped_source_date', mapped_status: 'fm_other_mapped_status',
      colon_in_value: 'fm_other_colon_in_value', tab: 'fm_other_tab', no_space_after_colon: 'fm_other_no_space_after_colon', wikilink: 'fm_other_wikilink',
      flow_map: 'fm_other_flow_map', special_start: 'fm_other_special_start', misc: 'fm_other_misc' };
    for (const c of causes) bump(counts, key[c]);
  }
  return { fm, body: complete ? after : text, after, complete, links };
}

// ------------------------------------------------------------------ fields
function strings(v: Val | undefined): string[] {
  if (!v) return [];
  if (v.kind === 'list') return v.v;
  if (v.v === '') return [];
  return v.quoted ? [v.v] : v.v.split(',').map((x) => x.trim());
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?[ \t]*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/** ms since epoch, or null. Date-only and zone-less values are UTC. */
export function parseDateMs(s: string): number | null {
  const m = DATE_RE.exec(s.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, se, ms] = [m[1], m[2], m[3], m[4] ?? '0', m[5] ?? '0', m[6] ?? '0', (m[7] ?? '0').padEnd(3, '0')].map(Number);
  if (y < 1900 || mo < 1 || mo > 12 || h > 23 || mi > 59 || se > 59) return null;
  const t = Date.UTC(y, mo - 1, d, h, mi, se, ms);
  if (new Date(t).getUTCDate() !== d) return null;
  let off = 0;
  if (m[8] && m[8] !== 'Z') {
    const digits = m[8].slice(1).replace(':', '');
    off = (m[8][0] === '-' ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2) || '0'));
    if (Math.abs(off) > 14 * 60) return null;
  }
  return t - off * 60000;
}

function fmDate(fm: Map<string, Val>, keys: string[], now: number, counts: Counts): number | null {
  for (const k of keys) {
    const v = fm.get(k);
    if (!v || (v.kind === 'str' && v.v === '')) continue;
    const ms = v.kind === 'str' ? parseDateMs(v.v) : null;
    if (ms === null) { bump(counts, 'date_invalid'); continue; }
    if (ms > now) { bump(counts, 'date_future'); continue; }
    return ms;
  }
  return null;
}

const PEOPLE_PROJECT = new Set(['person', 'people', 'project', 'projects']);
const isPeopleProject = (fm: Map<string, Val>): boolean =>
  ['type', 'tags', 'tag'].some((k) => strings(fm.get(k)).some((t) => PEOPLE_PROJECT.has(fold(t.replace(/^#/, '').split('/')[0]))));

const KNOWN = new Set(['title', 'aliases', 'alias', 'created', 'date', 'updated', 'modified', 'tags', 'tag', 'description', 'stale_after', 'source', 'source_date', 'sourced', 'status', 'superseded_by', 'type']);
// Keys whose value goes somewhere (or is counted on its own); every other key of a header that came off is dropped and counted.
const CARRIED = new Set(['title', 'aliases', 'alias', 'created', 'date', 'updated', 'modified', 'tags', 'tag', 'description', 'stale_after', 'source', 'source_date', 'sourced']);

export function parseNote(text: string, meta: ParseMeta, counts: Counts): ParsedNote {
  const clean = text.replace(/^\ufeff/, '');
  const { fm, body, after, complete, links } = splitFrontmatter(clean, splitLines(clean), counts, meta.now);

  const mapped = readMapped(fm);
  if (complete) { // the header really came off: count what was dropped with it
    const dropped = [...fm.keys()].filter((k) => !CARRIED.has(k) && !links.keys.has(k) && !((k === 'status' || k === 'superseded_by') && mapped.superseded)).length;
    if (dropped > 0) { bump(counts, 'fm_dropped_notes'); bump(counts, 'fm_dropped_keys', dropped); }
  }
  if (mapped.oneLine !== null) bump(counts, 'fm_description');
  if (mapped.staleAfter !== null) bump(counts, 'fm_stale_after');
  if (mapped.source !== null) bump(counts, 'fm_source');
  if (mapped.sourceDate !== null) bump(counts, 'fm_source_date');
  if (mapped.superseded) bump(counts, 'fm_superseded');
  if (fm.has('tags') || fm.has('tag')) bump(counts, 'tags_ignored');

  // title: frontmatter, else a first-line H1, else the file name. The H1 stays in the body either way.
  const fmTitle = fm.get('title');
  let title = fmTitle?.kind === 'str' ? cleanLine(fmTitle.v) : '';
  const first = /^(?:[ \t]*(?:\r\n|\n|\r))*([^\r\n]*)/.exec(after)![1]; // the H1 below the block counts even when the block stays in the body
  const h1 = /^#[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(first.slice(0, 2000));
  const h1Text = h1 ? cleanLine(h1[1]) : '';
  if (title === '' && h1Text !== '') { title = h1Text; bump(counts, 'title_from_h1'); }
  if (title === '') { title = cleanLine(stemOf(meta.fileName)) || 'Untitled'; bump(counts, 'title_from_file'); }
  const chars = [...title];
  if (chars.length > MAX_TITLE) { title = chars.slice(0, MAX_TITLE).join(''); bump(counts, 'title_truncated'); }

  // A header that came off must not lose its long description or source: they go first in the body (deterministic, so a second
  // run is the same). When the header stays in the body, its text is already there.
  let pageBody = body;
  if (complete) {
    const paragraphs: string[] = [];
    if (mapped.descToBody !== null) { paragraphs.push(mapped.descToBody); bump(counts, 'fm_description_to_body'); }
    if (mapped.sourceToBody && mapped.source !== null) { paragraphs.push(`Source: ${mapped.source}`); bump(counts, 'fm_source_to_body'); }
    if (links.lines.length > 0) { paragraphs.push(links.lines.join('\n')); bump(counts, 'fm_links_to_body'); }
    if (paragraphs.length > 0) pageBody = paragraphs.join('\n\n') + (body === '' ? '' : `\n\n${body}`);
  }

  // aliases
  const seen = new Set([fold(title)]);
  const aliases: string[] = [];
  for (const raw of [...strings(fm.get('aliases')), ...strings(fm.get('alias'))]) {
    const a = cleanLine(raw);
    if (a === '' || [...a].length > MAX_TITLE || seen.has(fold(a)) || aliases.length >= MAX_ALIASES) { bump(counts, 'aliases_dropped'); continue; }
    seen.add(fold(a));
    aliases.push(a);
  }

  // dates
  const c = fmDate(fm, ['created', 'date'], meta.now, counts);
  const u = fmDate(fm, ['updated', 'modified'], meta.now, counts);
  const clamp = (ms: number) => Math.min(ms, meta.now);
  const birth = meta.birthtimeMs > 0 ? meta.birthtimeMs : meta.mtimeMs;
  const createdMs = c ?? clamp(birth);
  const updatedMs = Math.max(u ?? clamp(meta.mtimeMs), createdMs);
  if (c === null || u === null) bump(counts, 'dates_from_file');
  // The page's "checked" day: frontmatter updated/modified, else date, else the file's modified day; null when unknown.
  const dateKey = fm.get('date');
  const dateMs = dateKey?.kind === 'str' ? parseDateMs(dateKey.v) : null;
  const checkedMs = u ?? (dateMs !== null && dateMs <= meta.now ? dateMs : meta.mtimeMs > 0 ? clamp(meta.mtimeMs) : null);

  return {
    title, aliases, body: pageBody,
    fmCreated: c === null ? null : new Date(c).toISOString(),
    fmUpdated: u === null ? null : new Date(u).toISOString(),
    created: new Date(createdMs).toISOString(),
    updated: new Date(updatedMs).toISOString(),
    peopleProject: isPeopleProject(fm),
    checkedDate: checkedMs === null ? null : new Date(checkedMs).toISOString().slice(0, 10),
    oneLine: mapped.oneLine, staleAfter: mapped.staleAfter, source: mapped.source, sourceDate: mapped.sourceDate, superseded: mapped.superseded,
  };
}
