// Page text is untrusted. It becomes a small tree of text, bold, links, headings, lists and quotes, which a component turns into
// elements. There is no HTML anywhere in this path: markup typed into a page stays as the text it was typed as.
//
// What is read:  ## Heading   **bold**   - list item   > quote   [words](https://address)
// A quote's first line is the quote; later lines of the same quote are its credit.
//
// Every step reads each character a bounded number of times (no regular expression with backtracking, no search that restarts),
// so a hostile page costs time in proportion to its length. `Stats.ops` counts the steps, so a test can prove it.
export type Inline = { t: 'text'; v: string } | { t: 'bold'; c: Inline[] } /** `page` marks a link to a page of ours (an address of this site), as against an https address. */
  | { t: 'link'; href: string; c: Inline[]; page?: true };
export type Block =
  | { t: 'p'; c: Inline[] }
  | { t: 'h'; level: 2 | 3; c: Inline[] }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'quote'; lines: Inline[][] }
  /** The text was longer than we read. Shown as a line of its own, never cut silently. */
  | { t: 'cut' };

/** The most we read from one page. Past this the text ends with a visible line (a `cut` block). */
export const MAX_CHARS = 1_000_000;
const MAX_DEPTH = 4;
const MAX_URL = 2_000;

/** Most nodes (blocks, bold, links and runs of text) we make from one page. Past it the text ends with the same visible cut line. */
export const MAX_NODES = 10_000;

export interface Stats {
  ops: number;
  /** The page links the server resolved: the raw text between [[ and ]] to the address it opens. Anything not in it stays plain words. */
  links?: ReadonlyMap<string, string>;
  /** Nodes made so far; starts at 0. */
  nodes?: number;
}

// Text that can turn the order of the letters around it (left-to-right and right-to-left marks and isolates) has no business in a link's words
const BIDI = /[\u202A-\u202E\u2066-\u2069]/g;

/** The address when it is a plain https address with no sign-in part; otherwise nothing. */
export function httpsOnly(value: string | null | undefined): string | null {
  if (!value || value.length > MAX_URL) return null;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x20 || c === 0x5c || c === 0x7f) return null; // space, control characters, backslash
  }
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && u.hostname ? u.href : null;
  } catch {
    return null;
  }
}

/** For each "(" its matching ")" (or -1), found in one pass. A ")" inside an address, such as /a_(b), pairs with its own "(". */
function parenMatches(s: string, stats: Stats): Int32Array {
  const match = new Int32Array(s.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < s.length; i++) {
    stats.ops++;
    const c = s.charCodeAt(i);
    if (c === 40) stack.push(i);
    else if (c === 41) {
      const open = stack.pop();
      if (open !== undefined) match[open] = i;
    }
  }
  return match;
}

function inline(s: string, stats: Stats, depth = 0, inLink = false): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  const used = (): boolean => ((stats.nodes = (stats.nodes ?? 0) + 1) > MAX_NODES);
  const flush = () => {
    if (buf) {
      stats.nodes = (stats.nodes ?? 0) + 1;
      out.push({ t: 'text', v: inLink ? buf.replace(BIDI, '') : buf });
    }
    buf = '';
  };
  const match = depth < MAX_DEPTH && !inLink && s.includes('[') ? parenMatches(s, stats) : null;
  // each search remembers where it last looked, so repeated opening marks never make it start over
  let boldFrom = -1;
  let boldAt = -1;
  let midFrom = -1;
  let midAt = -1;
  let wikiFrom = -1;
  let wikiAt = -1;
  const find = (needle: string, from: number, memo: 'bold' | 'mid' | 'wiki'): number => {
    stats.ops++;
    const lastFrom = memo === 'bold' ? boldFrom : memo === 'mid' ? midFrom : wikiFrom;
    const lastAt = memo === 'bold' ? boldAt : memo === 'mid' ? midAt : wikiAt;
    if (lastFrom >= 0 && from >= lastFrom && (lastAt === -1 || from <= lastAt)) return lastAt;
    const at = s.indexOf(needle, from);
    stats.ops += at < 0 ? s.length - from : at - from;
    if (memo === 'bold') [boldFrom, boldAt] = [from, at];
    else if (memo === 'mid') [midFrom, midAt] = [from, at];
    else [wikiFrom, wikiAt] = [from, at];
    return at;
  };
  let i = 0;
  while (i < s.length) {
    stats.ops++;
    if ((stats.nodes ?? 0) > MAX_NODES) {
      // out of nodes: the rest of the line is plain text
      buf += s.slice(i);
      break;
    }
    if (depth < MAX_DEPTH && s.charCodeAt(i) === 42 && s.charCodeAt(i + 1) === 42) {
      const end = find('**', i + 2, 'bold');
      if (end > i + 2 && !used()) {
        flush();
        out.push({ t: 'bold', c: inline(s.slice(i + 2, end), stats, depth + 1, inLink) });
        i = end + 2;
        continue;
      }
    }
    // A page link, [[Title]] or [[Title|words]]: a link only when the server's list (`stats.links`) has this exact text; otherwise plain words.
    // (The server works out which links open, per reader; the browser never looks a title up.)
    if (s.charCodeAt(i) === 91 && s.charCodeAt(i + 1) === 91) {
      const end = find(']]', i + 2, 'wiki');
      const inner = end > i + 2 ? s.slice(i + 2, end) : '';
      if (inner.trim() && !inner.includes('[') && !inner.includes(']')) {
        const bar = inner.indexOf('|');
        const shown = bar >= 0 && inner.slice(bar + 1).trim() ? inner.slice(bar + 1) : bar >= 0 ? inner.slice(0, bar) : inner;
        stats.ops += inner.length;
        const href = inLink ? undefined : stats.links?.get(inner);
        // the words of a link, with the direction marks taken out; when nothing is left of them, the title's; when nothing is left of that, it is not a link
        const clean = (t: string): string => t.trim().replace(BIDI, '').trim();
        const label = clean(shown) || clean(bar >= 0 ? inner.slice(0, bar) : inner);
        if (href && label && !used()) {
          flush();
          stats.nodes = (stats.nodes ?? 0) + 1;
          out.push({ t: 'link', href, page: true, c: [{ t: 'text', v: label }] });
        } else buf += inLink ? shown.replace(BIDI, '') : shown;
        i = end + 2;
        continue;
      }
    }
    if (match && s.charCodeAt(i) === 91) {
      const mid = find('](', i + 1, 'mid');
      const end = mid >= 0 ? (match[mid + 1] ?? -1) : -1;
      // the link opens at the LAST "[" before its "](": a "[" in front of that is only text
      const opener = end >= 0 ? s.lastIndexOf('[', mid - 1) : i;
      if (end >= 0 && opener > i) {
        buf += s.slice(i, opener);
        stats.ops += opener - i;
        i = opener;
        continue;
      }
      if (end >= 0 && !used()) {
        const href = end - mid - 2 <= MAX_URL ? httpsOnly(s.slice(mid + 2, end)) : null;
        const label = s.slice(i + 1, mid);
        flush();
        if (href) out.push({ t: 'link', href, c: inline(label, stats, depth + 1, true) });
        else for (const n of inline(label, stats, depth + 1, true)) out.push(n);
        i = end + 1;
        continue;
      }
    }
    buf += s[i];
    i++;
  }
  flush();
  return out;
}

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 0xa0;

/** Where the text starts after a prefix of `n` marks and then spaces; -1 if there is no space after the marks. */
function afterMarks(line: string, markLen: number): number {
  if (!isSpace(line.charCodeAt(markLen))) return -1;
  let i = markLen;
  while (i < line.length && isSpace(line.charCodeAt(i))) i++;
  return i;
}

export function parseRich(text: string, stats: Stats = { ops: 0 }): Block[] {
  const cut = text.length > MAX_CHARS;
  const source = cut ? text.slice(0, MAX_CHARS) : text;
  const blocks: Block[] = [];
  let para: string[] = [];
  const endPara = () => {
    if (para.length) blocks.push({ t: 'p', c: inline(para.join(' '), stats) });
    para = [];
  };
  let start = 0;
  let outOfNodes = false;
  while (start <= source.length) {
    if ((stats.nodes ?? 0) > MAX_NODES || blocks.length > MAX_NODES) {
      outOfNodes = true;
      break;
    }
    let end = source.indexOf('\n', start);
    if (end < 0) end = source.length;
    stats.ops += end - start + 1;
    let line = source.slice(start, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    start = end + 1;
    let hashes = 0;
    while (hashes < line.length && hashes < 7 && line.charCodeAt(hashes) === 35) hashes++;
    const headStart = hashes >= 1 && hashes <= 6 ? afterMarks(line, hashes) : -1;
    const first = line.charCodeAt(0);
    const itemStart = (first === 45 || first === 42) ? afterMarks(line, 1) : -1;
    const quote = first === 62;
    if (!line.trim()) endPara();
    else if (headStart >= 0) {
      endPara();
      blocks.push({ t: 'h', level: hashes <= 2 ? 2 : 3, c: inline(line.slice(headStart).trimEnd(), stats) });
    } else if (itemStart >= 0) {
      endPara();
      const last = blocks.at(-1);
      const item = inline(line.slice(itemStart).trimEnd(), stats);
      if (last?.t === 'ul') last.items.push(item);
      else blocks.push({ t: 'ul', items: [item] });
    } else if (quote) {
      endPara();
      const last = blocks.at(-1);
      const q = inline(line.slice(isSpace(line.charCodeAt(1)) ? 2 : 1).trimEnd(), stats);
      if (last?.t === 'quote') last.lines.push(q);
      else blocks.push({ t: 'quote', lines: [q] });
    } else para.push(line.trim());
  }
  endPara();
  if (cut || outOfNodes || (stats.nodes ?? 0) > MAX_NODES) blocks.push({ t: 'cut' });
  return blocks;
}

/** Bold and links only, for one short line such as the two sides of a disagreement. */
export const parseInline = (text: string, stats: Stats = { ops: 0 }): Inline[] => inline(text.slice(0, 2_000).replace(/\s+/g, ' '), stats);
