// "Crossed out is what goes away. Underlined is what's new." Turns two texts, or the core's unified diff (docs/API.md 11.4), into the rows two panels draw:
// the left one has what is only in the old text (crossed out), the right one what is only in the new (underlined). Text only, never HTML.
// A change is never told by colour alone: the rows carry the marks, and the screen draws a line through, an underline and a word for a screen reader.

export type Seg = { text: string; mark: boolean };
/** `same` is in both texts, `gone` only in the old, `new` only in the new, `gap` is text left out between two changes. */
export type Row = { kind: 'same' | 'gone' | 'new' | 'gap'; segs: Seg[] };
export type Op = { t: ' ' | '-' | '+'; s: string } | { t: 'gap' };
export interface Panels {
  left: Row[];
  right: Row[];
  /** How many lines went and came. */
  removed: number;
  added: number;
}

/** The core's own line when it will not work out a change (src/diff.ts). */
export const TOO_LARGE = 'The change is too large to show.';
/** More than this on either side is not worked out here (the core's own cap is 5,000 lines). */
const LINES_MAX = 5000;
const TABLE_MAX = 1_000_000;
const TOKENS_MAX = 400;
const CONTEXT = 3;

const lines = (s: string): string[] => {
  const a = s.split('\n');
  if (a.length > 0 && a[a.length - 1] === '') a.pop();
  return a;
};

/** The line by line difference of two texts (null when it is too big to work out). The same lines on both ends are trimmed first. */
export function lineOps(before: string, after: string): Op[] | null {
  const a = lines(before);
  const b = lines(after);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ma = a.slice(pre, a.length - suf);
  const mb = b.slice(pre, b.length - suf);
  if (a.length > LINES_MAX || b.length > LINES_MAX || (ma.length + 1) * (mb.length + 1) > TABLE_MAX) return null;
  const n = ma.length;
  const m = mb.length;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = ma[i] === mb[j] ? (L[(i + 1) * w + j + 1] ?? 0) + 1 : Math.max(L[(i + 1) * w + j] ?? 0, L[i * w + j + 1] ?? 0);
  const mid: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && ma[i] === mb[j]) {
      mid.push({ t: ' ', s: ma[i] as string });
      i++;
      j++;
    } else if (i < n && (j === m || (L[(i + 1) * w + j] ?? 0) >= (L[i * w + j + 1] ?? 0))) {
      mid.push({ t: '-', s: ma[i] as string });
      i++;
    } else {
      mid.push({ t: '+', s: mb[j] as string });
      j++;
    }
  }
  return [...a.slice(0, pre).map((s): Op => ({ t: ' ', s })), ...mid, ...a.slice(a.length - suf).map((s): Op => ({ t: ' ', s }))];
}

/** The core's unified diff text: its hunks, with a gap between two. The two header lines and anything else that is not a line of a hunk are left out. */
export function parseUnified(text: string): Op[] {
  const ops: Op[] = [];
  let inHunk = false;
  let first = true;
  for (const line of text.split('\n')) {
    if (line.startsWith('@@')) {
      if (!first) ops.push({ t: 'gap' });
      first = false;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue; // ("--- base" and "+++ proposed")
    const c = line[0];
    if (c === ' ' || c === '-' || c === '+') ops.push({ t: c, s: line.slice(1) });
  }
  return ops;
}

const tokens = (s: string): string[] => s.match(/\s+|[^\s]+/g) ?? [];

/** Which words of two lines are in only one of them. Null when the lines are too long to work out (the whole line is then marked). */
function wordMarks(a: string, b: string): { left: Seg[]; right: Seg[] } | null {
  const x = tokens(a);
  const y = tokens(b);
  if (x.length > TOKENS_MAX || y.length > TOKENS_MAX) return null;
  const n = x.length;
  const m = y.length;
  const w = m + 1;
  const L = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = x[i] === y[j] ? (L[(i + 1) * w + j + 1] ?? 0) + 1 : Math.max(L[(i + 1) * w + j] ?? 0, L[i * w + j + 1] ?? 0);
  const left: Seg[] = [];
  const right: Seg[] = [];
  const push = (to: Seg[], text: string, mark: boolean): void => {
    const last = to[to.length - 1];
    if (last && last.mark === mark) last.text += text;
    else to.push({ text, mark });
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) {
      push(left, x[i] as string, false);
      push(right, y[j] as string, false);
      i++;
      j++;
    } else if (i < n && (j === m || (L[(i + 1) * w + j] ?? 0) >= (L[i * w + j + 1] ?? 0))) {
      push(left, x[i] as string, true);
      i++;
    } else {
      push(right, y[j] as string, true);
      j++;
    }
  }
  // spaces between two marked words belong to the mark, and a mark that is only spaces is not one
  const tidy = (segs: Seg[]): Seg[] => {
    const out: Seg[] = [];
    for (let k = 0; k < segs.length; k++) {
      const s = segs[k] as Seg;
      const bridge = !s.mark && /^\s+$/.test(s.text) && out[out.length - 1]?.mark === true && segs[k + 1]?.mark === true;
      const mark = bridge || (s.mark && !/^\s+$/.test(s.text)) || (s.mark && out[out.length - 1]?.mark === true);
      const last = out[out.length - 1];
      if (last && last.mark === mark) last.text += s.text;
      else out.push({ text: s.text, mark });
    }
    return out;
  };
  return { left: tidy(left), right: tidy(right) };
}

const whole = (text: string): Seg[] => [{ text, mark: text.length > 0 }];
const plain = (text: string): Seg[] => [{ text, mark: false }];

/** The rows of the two panels. Runs of removed and added lines of the same length are matched line by line, so only the words that changed are marked. */
export function panelsFrom(ops: Op[]): Panels {
  const left: Row[] = [];
  const right: Row[] = [];
  let removed = 0;
  let added = 0;
  for (let k = 0; k < ops.length; ) {
    const op = ops[k] as Op;
    if (op.t === 'gap') {
      left.push({ kind: 'gap', segs: [] });
      right.push({ kind: 'gap', segs: [] });
      k++;
    } else if (op.t === ' ') {
      left.push({ kind: 'same', segs: plain(op.s) });
      right.push({ kind: 'same', segs: plain(op.s) });
      k++;
    } else {
      const gone: string[] = [];
      const came: string[] = [];
      while (k < ops.length && (ops[k] as Op).t !== ' ' && (ops[k] as Op).t !== 'gap') {
        const o = ops[k] as { t: '-' | '+'; s: string };
        (o.t === '-' ? gone : came).push(o.s);
        k++;
      }
      removed += gone.length;
      added += came.length;
      const paired = gone.length === came.length;
      // (a changed line always has something marked: a change of spaces alone marks the whole line)
      const marked = (segs: Seg[] | null | undefined, s: string): Seg[] => (segs && segs.some((x) => x.mark) ? segs : whole(s));
      gone.forEach((s, n) => left.push({ kind: 'gone', segs: marked(paired ? wordMarks(s, came[n] as string)?.left : null, s) }));
      came.forEach((s, n) => right.push({ kind: 'new', segs: marked(paired ? wordMarks(gone[n] as string, s)?.right : null, s) }));
    }
  }
  return { left, right, removed, added };
}

/** The same ops with only the lines near a change kept (three on each side), and a gap where lines were left out. */
export function withContext(ops: Op[], context = CONTEXT): Op[] {
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.t === ' ' || o.t === 'gap') return;
    for (let d = -context; d <= context; d++) if (i + d >= 0 && i + d < ops.length) keep[i + d] = true;
  });
  const out: Op[] = [];
  let skipped = false;
  ops.forEach((o, i) => {
    if (keep[i] || o.t === 'gap') {
      if (skipped && out.length > 0 && (out[out.length - 1] as Op).t !== 'gap') out.push({ t: 'gap' });
      skipped = false;
      out.push(o);
    } else skipped = true;
  });
  return out;
}

/** The change between two whole texts, as two panels, or null when it is too big to work out. */
export function diffPanels(before: string, after: string): Panels | null {
  const ops = lineOps(before, after);
  return ops === null ? null : panelsFrom(withContext(ops));
}

/** The core's unified diff, as two panels. `tooLarge` when the core would not work it out. */
export function unifiedPanels(text: string): Panels | { tooLarge: true } {
  if (text.trim() === TOO_LARGE) return { tooLarge: true };
  return panelsFrom(parseUnified(text));
}

/** A line of Markdown as plain words: the mark that makes it a list item, a heading or a quote is left off. */
const plainLine = (s: string): string => s.replace(/^\s*(?:[-*+]\s+|#{1,6}\s+|>\s*|\d+[.)]\s+)/, '').trim().replace(/\s+/g, ' ');
const cut = (s: string): string => ([...s].length > 80 ? `${[...s].slice(0, 79).join('').trimEnd()}\u2026` : s);

/**
 * What a change took away and what it put in, in the plainest way: the first changed line, as plain words, when it is short; else the words of it that changed.
 * Each is cut to 80 characters.
 */
export function firstChange(p: Panels): { old: string | null; neu: string | null } {
  // Only a line that went and a line that came in the same hunk belong together: the first changed hunk, and what it took away and put in.
  const hunkOf = (rows: Row[], kind: 'gone' | 'new'): { i: number; hunk: number } | null => {
    let hunk = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] as Row;
      if (r.kind === 'gap') hunk++;
      else if (r.kind === kind) return { i, hunk };
    }
    return null;
  };
  const gone = hunkOf(p.left, 'gone');
  const came = hunkOf(p.right, 'new');
  const first = Math.min(gone?.hunk ?? Infinity, came?.hunk ?? Infinity);
  const text = (rows: Row[], at: { i: number; hunk: number } | null): string | null => {
    if (!at || at.hunk !== first) return null;
    const row = rows[at.i] as Row;
    const line = plainLine(row.segs.map((s) => s.text).join(''));
    if (line && [...line].length <= 80) return line;
    const marked = row.segs.filter((s) => s.mark).map((s) => s.text.trim()).filter(Boolean).join(' \u2026 ');
    const out = (marked || line).trim().replace(/\s+/g, ' ');
    return out ? cut(out) : null;
  };
  return { old: text(p.left, gone), neu: text(p.right, came) };
}
