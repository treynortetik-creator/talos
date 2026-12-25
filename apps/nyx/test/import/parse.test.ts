import { describe, expect, it } from 'vitest';
import { parseNote, type ParseMeta } from '../../src/import/parse.ts';
import { counts, NOW } from './util.ts';

const meta = (over: Partial<ParseMeta> = {}): ParseMeta => ({ fileName: 'Glaze notes.md', mtimeMs: Date.parse('2030-05-05T10:00:00Z'), birthtimeMs: Date.parse('2030-01-01T00:00:00Z'), now: NOW, ...over });
const parse = (text: string, over: Partial<ParseMeta> = {}) => { const c = counts(); return { n: parseNote(text, meta(over), c), c }; };

describe('line endings, BOM, empty', () => {
  it('CRLF frontmatter is read; the body keeps its line endings exactly (CRLF and lone CR)', () => {
    const { n } = parse('---\r\ntitle: T\r\naliases: [a, b]\r\n---\r\nline1\r\nline2\rline3');
    expect(n.title).toBe('T');
    expect(n.aliases).toEqual(['a', 'b']);
    expect(n.body).toBe('line1\r\nline2\rline3');
  });
});

describe('frontmatter subset', () => {
  it('B6 property: every line outside the frontmatter block is in the body, byte for byte', () => {
    let seed = 99;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const pieces = ['---', '...', 'title: T', 'aliases: [a]', '- item', '# head', 'plain text', '', '  indented', 'k: v', '[[Link]]', 'x: "unclosed'];
    const eols = ['\n', '\r\n', '\r'];
    for (let i = 0; i < 400; i++) {
      const lines = Array.from({ length: 1 + rnd(9) }, () => pieces[rnd(pieces.length)]);
      const eol = eols[rnd(3)];
      const text = lines.join(eol) + (rnd(2) ? eol : '');
      const { n } = parse(text);
      // the body is a suffix of the text; if it is not the whole text then exactly a leading '---' ... closing block was taken
      expect(text.endsWith(n.body)).toBe(true);
      const cut = text.slice(0, text.length - n.body.length);
      if (cut !== '') {
        const cl = cut.split(/\r\n|\n|\r/);
        if (cl[cl.length - 1] === '') cl.pop();
        expect(cl[0].trimEnd()).toBe('---');
        expect(['---', '...']).toContain(cl[cl.length - 1].trimEnd());
        expect(cl.slice(1, -1).some((l) => /^[A-Za-z0-9_][^:]*:(\s|$)/.test(l))).toBe(true); // it had a key line
        expect(cl.slice(1, -1).every((l) => l === '' || /^(title|aliases): /.test(l))).toBe(true); // and nothing we do not read
      }
    }
  });
});

describe('F3: a cleanly formed header comes off the body; anything else stays', () => {
  it('property: no line outside a cleanly formed block is ever lost', () => {
    let seed = 2024;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const clean = ['title: T', 'title: U', 'aliases: [a, b]', 'alias: z', 'tags: [x]', 'created: 2025-01-01', 'updated: 2025-02-02', 'modified: 2025-03-03', 'date: 2025-04-04',
      'Word: value', 'word: v', 'status: draft', 'type: note', 'x: 5', 'k: "q"', 'description: One line', 'stale_after: 2999-01-01', 'source: A book', 'empty:', ''];
    const KNOWN_KEYS = new Set(['title', 'aliases', 'alias', 'created', 'date', 'updated', 'modified', 'tags', 'tag', 'description', 'stale_after', 'source', 'source_date', 'sourced', 'status', 'superseded_by', 'type']);
    const messy = ['notes: |', '  indented line', '  a: 1', 'x: {a: 1}', 'k: &a v', '# comment', 'title: "unclosed', 'title: [a]', 'created: 2024-13-45', 'w: v # side note', 'description: [a]', 'stale_after: soon'];
    const eols = ['\n', '\r\n'];
    for (let i = 0; i < 800; i++) {
      const lines = Array.from({ length: 1 + rnd(6) }, () => (rnd(3) ? clean[rnd(clean.length)] : messy[rnd(messy.length)]));
      const eol = eols[rnd(2)];
      const text = `---${eol}${lines.join(eol)}${eol}---${eol}BODY${eol}`;
      const keys = lines.filter((l) => l !== '').map((l) => /^([A-Za-z_]+):/.exec(l)?.[1]?.toLowerCase());
      const isClean = lines.every((l) => clean.includes(l)) && new Set(keys).size === keys.length && keys.some((k) => KNOWN_KEYS.has(k!));
      const { n } = parse(text);
      if (isClean) expect(n.body).toBe(`BODY${eol}`);
      else {
        // not a cleanly formed block (or not a frontmatter block at all): the whole file is the body
        expect(n.body).toBe(text);
      }
      const dropped = text.slice(0, text.length - n.body.length);
      if (dropped !== '') for (const l of dropped.split(/\r?\n/)) expect(l === '---' || clean.includes(l)).toBe(true);
    }
  });
});

describe('header keys whose value is only wiki links go into the body', () => {
  it('property: every [[link]] of the file is in the page', () => {
    let seed = 8;
    const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = <T,>(a: T[]) => a[Math.floor(next() * a.length)];
    const link = () => `[[${pick(['Home', 'Kiln vent', 'Cone chart', 'Glaze notes', 'a/b'])}${pick(['', '|alias', '#heading', '#^blk'])}]]`;
    const forms: ((ls: string[]) => string[])[] = [
      (ls) => [`${ls.join(', ')}`], (ls) => [`"${ls[0]}"`], (ls) => ['', ...ls.map((l) => `  - ${l}`)], (ls) => [`[${ls.map((l) => `"${l}"`).join(', ')}]`],
      (ls) => [`${ls.join(' ')} and text`], (ls) => ['', ...ls.map((l) => `  - ${l}`), '  - plain item'], (ls) => [`see ${ls[0]}`],
    ];
    for (let i = 0; i < 400; i++) {
      const nkeys = 1 + Math.floor(next() * 3);
      const lines: string[] = ['title: T'];
      for (let k = 0; k < nkeys; k++) {
        const ls = Array.from({ length: 1 + Math.floor(next() * 3) }, link);
        const f = pick(forms)(ls);
        lines.push(`${pick(['up', 'Related', 'see-also', 'x_ref'])}${k}:${f[0] === '' ? '' : ' '}${f[0]}`, ...f.slice(1));
      }
      const text = `---\n${lines.join('\n')}\n---\nBody with ${link()} and ${link()}\n`;
      const { n } = parse(text);
      for (const l of text.match(/\[\[[^\[\]]+\]\]/g)!) expect(n.body).toContain(l);
      expect(parse(text).n.body).toBe(n.body); // deterministic
    }
  });
});

