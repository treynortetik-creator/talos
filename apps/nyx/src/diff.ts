/** A unified diff of two Markdown sources with 3 lines of context (API.md 11.4). Text only; never HTML. */
export const lines = (s: string): string[] => { const a = s.split('\n'); if (a.length && a[a.length - 1] === '') a.pop(); return a; };

type Op = { t: ' ' | '-' | '+'; s: string };

/** More lines than this on either side, or a changed middle bigger than TABLE_MAX cells: the diff is not worked out. */
export const DIFF_LINES_MAX = 5000;
const TABLE_MAX = 1_000_000;
export const TOO_LARGE = 'The change is too large to show.';

/** The edit script, or null when it is too big to work out. Prefix and suffix are trimmed first; one flat table for the middle. */
function script(a: string[], b: string[]): { ops: Op[]; tooLarge: false } | { tooLarge: true; added: number; removed: number } {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ma = a.slice(pre, a.length - suf); const mb = b.slice(pre, b.length - suf);
  if (a.length > DIFF_LINES_MAX || b.length > DIFF_LINES_MAX || (ma.length + 1) * (mb.length + 1) > TABLE_MAX) {
    return { tooLarge: true, added: mb.length, removed: ma.length }; // upper bounds: everything in the middle
  }
  const mid: Op[] = [];
  const n = ma.length; const m = mb.length; const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = ma[i] === mb[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  let i = 0; let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && ma[i] === mb[j]) { mid.push({ t: ' ', s: ma[i] }); i++; j++; }
    else if (i < n && (j === m || L[(i + 1) * w + j] >= L[i * w + j + 1])) { mid.push({ t: '-', s: ma[i] }); i++; }
    else { mid.push({ t: '+', s: mb[j] }); j++; }
  }
  return { tooLarge: false, ops: [...a.slice(0, pre).map((s) => ({ t: ' ' as const, s })), ...mid, ...a.slice(a.length - suf).map((s) => ({ t: ' ' as const, s }))] };
}

export function unifiedDiff(before: string, after: string, labelBefore: string, labelAfter: string, context = 3) {
  if (before === after) return { format: 'unified' as const, added_lines: 0, removed_lines: 0, text: '' };
  const sc = script(lines(before), lines(after));
  if (sc.tooLarge) return { format: 'unified' as const, added_lines: sc.added, removed_lines: sc.removed, text: TOO_LARGE };
  const ops = sc.ops;
  const added = ops.filter((o) => o.t === '+').length; const removed = ops.filter((o) => o.t === '-').length;
  if (!added && !removed) return { format: 'unified' as const, added_lines: 0, removed_lines: 0, text: '' }; // only a final newline differs
  const changed: number[] = [];
  ops.forEach((o, i) => { if (o.t !== ' ') changed.push(i); });
  // Group changes whose context would touch.
  const groups: [number, number][] = [];
  for (const i of changed) {
    const last = groups[groups.length - 1];
    if (last && i - last[1] <= 2 * context + 1) last[1] = i; else groups.push([i, i]);
  }
  let text = `--- ${labelBefore}\n+++ ${labelAfter}\n`;
  // Line numbers (1-based) of each op in the old and new text.
  const oldAt: number[] = []; const newAt: number[] = [];
  let o = 1; let n = 1;
  for (const op of ops) { oldAt.push(o); newAt.push(n); if (op.t !== '+') o++; if (op.t !== '-') n++; }
  for (const [first, lastChange] of groups) {
    const from = Math.max(0, first - context); const to = Math.min(ops.length - 1, lastChange + context);
    const slice = ops.slice(from, to + 1);
    const oldCount = slice.filter((x) => x.t !== '+').length; const newCount = slice.filter((x) => x.t !== '-').length;
    const oldStart = oldCount ? oldAt[from] : oldAt[from] - 1; const newStart = newCount ? newAt[from] : newAt[from] - 1;
    text += `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n`;
    for (const x of slice) text += `${x.t}${x.s}\n`;
  }
  return { format: 'unified' as const, added_lines: added, removed_lines: removed, text };
}
