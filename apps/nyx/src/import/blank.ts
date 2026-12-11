// A refused note, with its secrets taken out: every value the detector objects to is replaced by BLANK_MARK, the rest of the line stays (when the whole
// line is the secret, or the secret is a private key block, the whole line or block goes). Nothing here keeps or returns a value or the text of a line:
// the answer is the blanked text and, for each place, a line number and a plain-words kind.
//
// The detector (secrets.ts) is the judge: places are found by asking it about parts of the text (halves, then smaller, then single lines and words), and
// the finished text is checked by it once more. If anything still trips, or the work takes too long, no blanked text is given: a blanked page must
// never hold a secret.
import { REMOVED_MARK, detectSecrets, fold, keywordSpans, normalise, type SecretReason } from './secrets.ts';

export const BLANK_MARK = REMOVED_MARK;
export const STILL_SECRET = 'still looks secret after blanking';
export const KINDS: Record<SecretReason, string> = {
  private_key: 'private key block', token_prefix: 'API key', connection_string: 'password in a web address',
  credential_line: 'password line', high_entropy: 'long random string', card_number: 'card number with its code',
};
export const NAME_KIND = 'file name that says it holds secrets';
/** The file's own path holds a secret: the page title and source id would carry it, so such a file is never released. */
export const PATH_KIND = 'secret in the file name';
/** The file could not be read as text, so there is nothing to blank. */
export const UNREADABLE_KIND = "couldn't be read to blank";
/** A refused file whose kind is one of these has no blanked copy and can never be released; any other kind means a blanked copy exists. */
export const NOT_RELEASABLE = [STILL_SECRET, PATH_KIND, UNREADABLE_KIND];
export interface Found { line: number | null; kind: string }
export interface BlankResult { text: string | null; found: Found[] }

interface L { t: string | null; eol: string }
class Timeout extends Error {}

const PK_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/;
const PK_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z ]{0,20}-----/;
const CONN_PW = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{0,80}(?:@[^\s:/@]{1,80})?:)([^\s]{1,200})(@[^\s@])/i;
const PIECES = /(\s+|[|,;()<>"'`])/;
const MAX_PIECES = 400; // words and values in one line that are tried one by one; a longer line goes whole
const SEP_ONLY = /^(?:\s+|[|,;()<>"'`])?$/;
const CARD_RUN = /(?<!\d)\d{4}(?:[ -]?\d{2,6}){2,4}(?!\d)/g;
const CARD_CODE = /\b(cvv2?|cvc2?|pin|password|passcode|security[ _-]?code)(\W{0,3})(\d{3,8})\b/gi;
/** Is this word one the detector reads as a label ("password", "token", "cvv")? Such a word is never the thing to remove: the value after it is. */
const labels = new Map<string, boolean>();
const isLabel = (w: string): boolean => {
  const k = w.replace(/[:=]+$/, '').toLowerCase();
  if (!/^[\p{L}][\p{L} _-]{0,30}$/u.test(k)) return false;
  let r = labels.get(k);
  if (r === undefined) { r = ['Zq7!x9Lm2Pw4', '482913', 'k3Fv9wQ2xT7a'].some((v) => detectSecrets(`${k}: ${v}`).length > 0); labels.set(k, r); }
  return r;
};


// confusable letters folded the way the detector folds them
const CONF = /[Ͱ-ϿЀ-ԯ]/;
/** A line's normalised and lower-cased forms (same length as each other) and, for each normalised index, where it starts and ends in the raw line. */
function normMap(t: string): { norm: string; lower: string; f(i: number): number; e(i: number): number } | null {
  if (!/[^\x00-\x7f]/.test(t)) return { norm: t, lower: t.toLowerCase(), f: (i) => i, e: (i) => i + 1 }; // plain ASCII, any length: indices are the same
  if (t.length > 20000) return null; // a long line with other characters is not mapped: its labels are not known, so the caller blanks it whole
  let norm = ''; let lower = ''; const from: number[] = []; const to: number[] = [];
  let pos = 0;
  for (const ch of t) {
    let n = normalise(ch);
    if (CONF.test(n)) n = fold(n);
    for (let k = 0; k < n.length; k++) {
      const l = n[k].toLowerCase();
      norm += n[k]; lower += l.length === 1 ? l : n[k]; from.push(pos); to.push(pos + ch.length);
    }
    pos += ch.length;
  }
  return { norm, lower, f: (i) => from[i], e: (i) => to[i] };
}

const PHRASE_KIND = (k: { kind: string }, lower: string, s: number, e: number): boolean => k.kind === 'phrase' || /^(?:seed|pass[ _-]?phrase|passphrase)/.test(lower.slice(s, e));
const CONT_LINE = /^[ \t]*(?:(?:[-*+]|\d{1,3}[.)]?)[ \t]+)?[\p{L}\p{N}][\p{L}\p{N}'’ _.,-]*$/u;
const BULLET = /^([ \t]*(?:(?:[-*+]|\d{1,3}[.)])[ \t]+)?)/;

/** `maxChecks` (dev and tests only, see imports.ts) also stops the work after that many questions put to the detector, which makes the stop independent of the machine's speed. */
export function blankSecrets(text: string, o: { budgetMs?: number; deadlineAt?: number; maxChecks?: number } = {}): BlankResult {
  let checks = 0;
  const deadline = Math.min(Date.now() + (o.budgetMs ?? 4000), o.deadlineAt ?? Infinity);
  const parts = text.split(/(\r\n?|\n)/);
  const lines: L[] = [];
  for (let i = 0; i < parts.length; i += 2) lines.push({ t: parts[i], eol: parts[i + 1] ?? '' });
  const found = new Map<number, string>(); // line index -> kind

  const joinRange = (a: number, b: number, sub?: { i: number; t: string }): string => {
    const out: string[] = [];
    for (let i = a; i < b; i++) { const t = sub && sub.i === i ? sub.t : lines[i].t; if (t !== null) out.push(t); }
    return out.join('\n');
  };
  const tick = (): void => { if (Date.now() >= deadline || (o.maxChecks !== undefined && ++checks > o.maxChecks)) throw new Timeout(); };
  const bad = (a: number, b: number, sub?: { i: number; t: string }): boolean => {
    tick();
    return detectSecrets(joinRange(a, b, sub)).length > 0;
  };

  try {
    tick();
    if (!detectSecrets(text).length) return { text, found: [{ line: null, kind: NAME_KIND }] }; // refused for its name only
    // 1. private key blocks: the whole block, from its BEGIN to its END, blank lines inside it ignored (to the next blank line only when there is no END)
    const nline = (t: string): string => (/[^\x00-\x7f]/.test(t) ? (normMap(t)?.norm ?? t) : t);
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].t;
      if (t === null) continue;
      tick();
      const nt = nline(t);
      const m = PK_BEGIN.exec(nt);
      if (!m) continue;
      const exact = nt.length === t.length; // indices of the normalised line are those of the raw one
      let j = i; let suffix = '';
      const same = PK_END.exec(nt.slice(m.index + m[0].length));
      if (same) suffix = exact ? t.slice(m.index + m[0].length + same.index + same[0].length) : '';
      else {
        let end = -1;
        for (let k = i + 1; k < Math.min(lines.length, i + 400); k++) {
          const tk = lines[k].t ?? '';
          const e = PK_END.exec(nline(tk));
          if (e) { end = k; suffix = nline(tk).length === tk.length ? tk.slice(e.index + e[0].length) : ''; break; }
        }
        if (end >= 0) j = end;
        else { let k = i; while (k + 1 < lines.length && (lines[k + 1].t ?? '').trim() !== '' && k + 1 < i + 400) k++; j = k; }
      }
      lines[i].t = (exact ? t.slice(0, m.index) : '') + BLANK_MARK + suffix;
      for (let k = i + 1; k <= j; k++) lines[k].t = null;
      found.set(i, KINDS.private_key);
    }
    // 2. phrases and codes (seed, recovery, mnemonic, backup codes): from after the label to the end of the line, and the lines that carry on the same list
    phrases();
    // 3. what the detector still objects to: find the places, blank each, and look again (a few rounds)
    for (let round = 0; round < 4 && bad(0, lines.length); round++) {
      const spans: [number, number][] = [];
      locate(0, lines.length, spans);
      for (const [a, b] of spans.reverse()) blankSpan(a, b);
    }
    wrapped();
    if (bad(0, lines.length)) return { text: null, found: [...flat(found), { line: null, kind: STILL_SECRET }] };
    return { text: lines.filter((l) => l.t !== null).map((l) => l.t + l.eol).join(''), found: flat(found) };
  } catch (e) {
    if (e instanceof Timeout) return { text: null, found: [...flat(found), { line: null, kind: STILL_SECRET }] };
    throw e;
  }

  function flat(m: Map<number, string>): Found[] {
    return [...m].sort((x, y) => x[0] - y[0]).slice(0, 200).map(([i, kind]) => ({ line: i + 1, kind }));
  }

  /** The label's end in the raw line, for the last phrase-type label of the line (or -1). */
  function phraseEnd(t: string): number {
    const nm = normMap(t);
    if (!nm) return -1;
    let end = -1;
    for (const k of keywordSpans(nm.norm, nm.lower)) if (PHRASE_KIND(k, nm.lower, k.start, k.end)) end = Math.max(end, nm.e(k.end - 1));
    return end;
  }

  function phrases(): void {
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].t;
      if (t === null || t.length < 4 || !/[a-zA-ZͰ-ԯ]/.test(t)) continue;
      const end = phraseEnd(t);
      if (end < 0) continue;
      tick();
      const sep = /^[\s:=>|*_"'`–—-]*/.exec(t.slice(end))![0];
      const tail = t.slice(end + sep.length);
      if (sep === '' && /^[\p{L}\p{N}@./]/u.test(tail)) continue; // the label is only the start of a longer word
      const hasTail = /[\p{L}\p{N}]/u.test(tail) && !markerOnlyText(tail);
      // lines that carry on the same list
      const cont: number[] = [];
      let blanks = 0;
      for (let j = i + 1; j < lines.length && cont.length < 60; j++) {
        const tj = lines[j].t;
        if (tj === null) continue;
        if (tj.trim() === '') { if (hasTail || cont.length > 0 || ++blanks > 2) break; continue; }
        if (tj.length > 200 || /^#{1,6}[ \t]/.test(tj) || /^[ \t]*(?:```|~~~)/.test(tj) || !CONT_LINE.test(tj) || markerOnlyText(tj)) break;
        if (hasTail && !BULLET.exec(tj)![0].trim() && !/^[ \t]*[a-z]{3,10}(?: [a-z]{3,10})*[ \t]*$/.test(tj)) break; // a wrapped phrase, not the next paragraph
        cont.push(j);
      }
      if (!hasTail && !cont.length) continue;
      const probe = (cand: string | null): boolean => {
        tick();
        const out: string[] = [];
        for (let k = i; k <= (cont.at(-1) ?? i); k++) { const tk = k === i ? (cand ?? t) : lines[k].t; if (tk !== null) out.push(tk); }
        return detectSecrets(out.join('\n')).length > 0;
      };
      if (!probe(null)) continue; // the detector has no objection to this list
      if (hasTail) lines[i].t = t.slice(0, end + sep.length) + BLANK_MARK;
      for (const j of cont) lines[j].t = BULLET.exec(lines[j].t!)![0] + BLANK_MARK;
      for (const k of hasTail ? [i, ...cont] : cont) found.set(k, KINDS.credential_line);
    }
  }
  function markerOnlyText(x: string): boolean { return x.replace(/\[secret removed on import\]/g, '').replace(/[\s\p{P}]/gu, '') === '' && x.includes('[secret'); }

  /** A token that wrapped onto the next line: when a line ends in the marker and the next is one bare run of letters and digits, it goes too. */
  function wrapped(): void {
    for (let i = 0; i + 1 < lines.length; i++) {
      const t = lines[i].t;
      if (t === null || !found.has(i) || !t.trimEnd().endsWith(BLANK_MARK)) continue;
      let j = i + 1;
      while (j < lines.length && lines[j].t === null) j++;
      const n = lines[j]?.t;
      if (n !== undefined && n !== null && /^[ \t]*[A-Za-z0-9_+/=.-]{8,}[ \t]*$/.test(n) && !n.includes(BLANK_MARK)) { lines[j].t = BLANK_MARK; found.set(j, found.get(i)!); }
    }
  }

  /** Smallest places: halves that are bad, down to one line; a secret across the middle (a heading and its value) is found by small windows around it. */
  function locate(lo: number, hi: number, out: [number, number][]): void {
    if (!bad(lo, hi)) return;
    if (hi - lo === 1) { out.push([lo, hi]); return; }
    const mid = (lo + hi) >> 1; const before = out.length;
    locate(lo, mid, out); locate(mid, hi, out);
    if (out.length > before) return;
    for (let w = 2; w <= Math.min(hi - lo, 40); w++) {
      for (let s = Math.max(lo, mid - w + 1); s <= mid - 1 && s + w <= hi; s++) if (bad(s, s + w)) { out.push([s, s + w]); return; }
    }
    out.push([lo, hi]);
  }

  /**
   * Ways to blank one line, the most precise first, made one at a time (never all at once): a card number, a password in a web address, the part after = or :,
   * a whole word from the last word back (never a word that is part of a label such as "seed phrase"), then everything after a label. A line with more than
   * MAX_PIECES words is not tried word by word.
   */
  function* candidates(t: string, cardToo: boolean): Generator<string> {
    if (cardToo) { const card = t.replace(CARD_RUN, BLANK_MARK).replace(CARD_CODE, `$1$2${BLANK_MARK}`); if (card !== t) yield card; }
    if (CONN_PW.test(t)) yield t.replace(CONN_PW, `$1${BLANK_MARK}$3`);
    const ps = t.split(PIECES);
    const nm = normMap(t);
    if (nm && ps.length <= 2 * MAX_PIECES) { // no map (a long line with other characters): its labels are unknown, so no word is tried and the line goes whole
      // where each piece sits, and which pieces are only part of a label
      const spans = keywordSpans(nm.norm, nm.lower).map((k) => [nm.f(k.start), nm.e(k.end - 1)] as const);
      const starts: number[] = []; let at = 0;
      for (const p of ps) { starts.push(at); at += p.length; }
      const inLabel = (j: number): boolean => {
        const a = starts[j]; const b = a + ps[j].length;
        for (let x = a; x < b; x++) { if (!/[\p{L}\p{N}]/u.test(t[x] ?? ' ')) continue; if (!spans.some(([s, e]) => x >= s && x < e)) return false; }
        return true;
      };
      for (let j = ps.length - 1; j >= 0; j--) {
        tick();
        const p = ps[j];
        if (SEP_ONLY.test(p) || p === BLANK_MARK || !/[\p{L}\p{N}]/u.test(p)) continue; // only words and values, never a bare punctuation mark
        const k = p.search(/[:=]/);
        if (k >= 0 && k < p.length - 1) yield [...ps.slice(0, j), p.slice(0, k + 1) + BLANK_MARK, ...ps.slice(j + 1)].join('');
        if (!isLabel(p) && !inLabel(j)) yield [...ps.slice(0, j), BLANK_MARK, ...ps.slice(j + 1)].join('');
      }
      // everything after the last label that is followed by something
      const nm2 = keywordSpans(nm.norm, nm.lower);
      for (let q = nm2.length - 1; q >= 0; q--) {
        const end = nm!.e(nm2[q].end - 1);
        const sep = /^[\s:=>|*_"'`–—-]*/.exec(t.slice(end))![0];
        if (sep !== '' && /[\p{L}\p{N}]/u.test(t.slice(end + sep.length))) yield t.slice(0, end + sep.length) + BLANK_MARK;
      }
    }
  }

  function blankSpan(a: number, b: number): void {
    const reasons = detectSecrets(joinRange(a, b));
    const kind = reasons.length ? KINDS[reasons[0]] : STILL_SECRET;
    for (let i = b - 1; i >= a; i--) {
      const t = lines[i].t;
      if (t === null) continue;
      for (const cand of candidates(t, reasons.includes('card_number'))) {
        if (!bad(a, b, { i, t: cand })) { lines[i].t = cand; found.set(i, kind); return; }
      }
    }
    for (let i = b - 1; i >= a; i--) {
      if (lines[i].t !== null && !bad(a, b, { i, t: BLANK_MARK })) { lines[i].t = BLANK_MARK; found.set(i, kind); return; }
    }
    lines[a].t = BLANK_MARK; found.set(a, kind); // nothing smaller cleans it: the whole place goes
    for (let i = a + 1; i < b; i++) lines[i].t = null;
  }
}
