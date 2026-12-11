// The match marks of a search snippet: [start, end) in UTF-16 units into the snippet's text (the core's own words for it). They come from another
// program, so none is trusted: each is clamped to the text, a range that is empty, backwards or not a whole number is dropped, the rest are sorted and
// merged where they overlap or touch, and a range never cuts a letter made of two units (an emoji) in half. The result is text and a yes or no for bold:
// there is no HTML anywhere in this path.
export interface Segment {
  text: string;
  bold: boolean;
}

/** The most ranges looked at; the core sends a handful. */
const MAX_MARKS = 500;

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

export function markSegments(text: string, marks: unknown): Segment[] {
  if (!text) return [];
  const ranges: [number, number][] = [];
  if (Array.isArray(marks)) {
    for (const m of marks.slice(0, MAX_MARKS) as unknown[]) {
      if (!Array.isArray(m) || m.length !== 2) continue;
      const [a, b] = m as [unknown, unknown];
      if (typeof a !== 'number' || typeof b !== 'number' || !Number.isInteger(a) || !Number.isInteger(b)) continue;
      let start = Math.max(0, a);
      let end = Math.min(text.length, b);
      if (start >= end) continue;
      if (start > 0 && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1))) start--;
      if (end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end))) end++;
      ranges.push([start, end]);
    }
  }
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  const out: Segment[] = [];
  let at = 0;
  for (const [s, e] of merged) {
    if (s > at) out.push({ text: text.slice(at, s), bold: false });
    out.push({ text: text.slice(s, e), bold: true });
    at = e;
  }
  if (at < text.length) out.push({ text: text.slice(at), bold: false });
  return out;
}
