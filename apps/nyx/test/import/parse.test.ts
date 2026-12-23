import { describe, expect, it } from 'vitest';
import { parseNote, type ParseMeta } from '../../src/import/parse.ts';
import { counts, NOW } from './util.ts';

const meta = (over: Partial<ParseMeta> = {}): ParseMeta => ({ fileName: 'Glaze notes.md', mtimeMs: Date.parse('2030-05-05T10:00:00Z'), birthtimeMs: Date.parse('2030-01-01T00:00:00Z'), now: NOW, ...over });
const parse = (text: string, over: Partial<ParseMeta> = {}) => { const c = counts(); return { n: parseNote(text, meta(over), c), c }; };

describe('title', () => {
  it('else the first line H1', () => {
    const { n, c } = parse('# Heading Title\n\nbody text');
    expect(n.title).toBe('Heading Title');
    expect(n.body).toBe('# Heading Title\n\nbody text'); // the body is exactly as written: the H1 stays
    expect(c.title_from_h1).toBe(1);
  });
  it('the H1 is never removed from the body, equal to the title or not', () => {
    expect(parse('---\ntitle: Same\n---\n# Same\nbody').n.body).toBe('# Same\nbody');
    expect(parse('---\ntitle: One\n---\n# Two\nbody').n.body).toBe('# Two\nbody');
  });
});

describe('line endings, BOM, empty', () => {
  it('CRLF frontmatter is read; the body keeps its line endings exactly (CRLF and lone CR)', () => {
    const { n } = parse('---\r\ntitle: T\r\naliases: [a, b]\r\n---\r\nline1\r\nline2\rline3');
    expect(n.title).toBe('T');
    expect(n.aliases).toEqual(['a', 'b']);
    expect(n.body).toBe('line1\r\nline2\rline3');
  });
  it('nothing is trimmed from the body', () => {
    expect(parse('a\n\n  b  \n\n\n').n.body).toBe('a\n\n  b  \n\n\n');
    expect(parse('---\ntitle: T\n---\n\n  indented\n').n.body).toBe('\n  indented\n');
  });
});

describe('frontmatter subset', () => {
  it('bad dates are counted and fall back to file times; nothing is ever in the future', () => {
    const bad = parse('---\ncreated: 2024-13-45\nupdated: yesterday\n---\nx');
    expect(bad.c.date_invalid).toBe(2);
    expect(bad.n.fmCreated).toBeNull();
    expect(bad.n.created).toBe('2030-01-01T00:00:00.000Z');
    expect(bad.n.updated).toBe('2030-05-05T10:00:00.000Z');
    expect(bad.c.dates_from_file).toBe(1);
    expect(parse('---\ncreated: 2024-02-30\n---\nx').c.date_invalid).toBe(1);
    const fut = parse('---\ncreated: 2099-01-01\nupdated: 2099-01-02\n---\nx');
    expect(fut.c.date_future).toBe(2);
    expect(Date.parse(fut.n.created)).toBeLessThanOrEqual(NOW);
    expect(Date.parse(fut.n.updated)).toBeLessThanOrEqual(NOW);
  });
  it('a leading --- that is not frontmatter (horizontal rule) keeps the whole text', () => {
    const t = '---\nSome prose here, not yaml\nmore prose\n---\nrest';
    const { n, c } = parse(t);
    expect(n.body).toBe(t);
    expect(c.fm_rejected).toBe(1);
  });
  it('unclosed frontmatter keeps the whole text', () => {
    const t = '---\ntitle: T\nno closing line';
    expect(parse(t).n.body).toBe(t);
  });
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

describe('R1: a kept block still lets the H1 below it name the note; more reasons to keep the block', () => {
  it('H1 after a block we keep is the title', () => {
    const t = '---\nstatus: draft\n---\n# Real title\n\ntext';
    const { n } = parse(t);
    expect(n.title).toBe('Real title');
    expect(n.body).toBe('# Real title\n\ntext');
    const kept = '---\nstatus: draft\nnested:\n  a: 1\n---\n# Real title\n\ntext'; // a block that stays in the body
    expect(parse(kept).n.title).toBe('Real title');
    expect(parse(kept).n.body).toBe(kept);
  });
});

describe('F3: a cleanly formed header comes off the body; anything else stays', () => {
  it('every key must look like an identifier; a key with a space keeps the header', () => {
    const t = '---\ntitle: T\nFlour mix: 500 g\n---\nbody';
    expect(parse(t).n.body).toBe(t);
    const u = '---\ntitle: T\nkey-with_dash2: v\n---\nbody';
    expect(parse(u).n.body).toBe('body');
  });
  it('an unread key whose value is longer than 200 characters keeps the header; a known key may be long', () => {
    const long = `---\ntitle: T\nnote: ${'w'.repeat(201)}\n---\nbody`;
    expect(parse(long).n.body).toBe(long);
    expect(parse(`---\ntitle: T\nnote: ${'w'.repeat(200)}\n---\nbody`).n.body).toBe('body');
  });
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

describe('a long description and source go into the body: nothing is cut', () => {
  const sentence = (n: number) => `${'word '.repeat(n).trim()}.`;
  it('a longer description: the one line is its first sentence, the full text is the first paragraph of the body', () => {
    const d = `First sentence here. ${sentence(80)}`;
    expect(d.length).toBeGreaterThan(280);
    const { n, c } = parse(`---\ntitle: T\ndescription: ${d}\n---\nbody`);
    expect(n.oneLine).toBe('First sentence here.');
    expect(n.body).toBe(`${d}\n\nbody`);
    expect(c.fm_description_to_body).toBe(1);
    expect(c.fm_kept_in_body).toBe(0); // the header came off
  });
  it('property: the full description and source are always in the page; it is deterministic', () => {
    let seed = 31;
    const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const words = ['kiln', 'glaze', 'firing', 'cone', 'clay', 'wheel', 'shelf', 'studio'];
    const para = (n: number) => Array.from({ length: n }, (_, i) => words[Math.floor(next() * words.length)] + (next() < 0.1 && i < n - 1 ? '.' : '')).join(' ');
    for (let i = 0; i < 300; i++) {
      const d = para(1 + Math.floor(next() * 90)) + '.';
      const so = para(1 + Math.floor(next() * 40));
      const text = `---\ntitle: T\ndescription: ${d}\nsource: ${so}\n---\nBODY\n`;
      const a = parse(text);
      const b = parse(text);
      expect(b.n.body).toBe(a.n.body);
      expect(b.n.oneLine).toBe(a.n.oneLine);
      expect([...a.n.oneLine!].length).toBeLessThanOrEqual(280);
      if (d.length > 280) expect(a.n.body).toContain(d); else expect(a.n.oneLine).toBe(d);
      if (so.length > 120) expect(a.n.body).toContain(`Source: ${so}`);
      expect(a.n.body.endsWith('BODY\n')).toBe(true);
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

describe('mapped header keys', () => {
  it('status superseded or archived (any case) or a non-empty superseded_by: superseded', () => {
    for (const fm of ['status: superseded', 'status: Archived', 'status: "SUPERSEDED"', 'superseded_by: new-note', 'superseded_by: "[[New]]"']) {
      const { n, c } = parse(`---\n${fm}\n---\nx`);
      expect(n.superseded).toBe(true);
      expect(n.body).toBe(fm.includes('[[') ? `superseded_by: ${fm.match(/\[\[[^\]]+\]\]/)![0]}\n\nx` : 'x'); // a link is kept in the body
      expect(c.fm_superseded).toBe(1);
    }
    for (const fm of ['status: draft', 'status: active', 'superseded_by:', 'superseded_by: ""']) expect(parse(`---\n${fm}\n---\nx`).n.superseded).toBe(false);
  });
});

describe('checked date (insert only, for the page)', () => {
  it('the day of the frontmatter updated/modified, else date, else the file time; never in the future', () => {
    expect(parse('---\nupdated: 2025-03-05T23:30:00Z\n---\nx').n.checkedDate).toBe('2025-03-05');
    expect(parse('---\nmodified: 2025-04-01\n---\nx').n.checkedDate).toBe('2025-04-01');
    expect(parse('---\ndate: 2025-02-02\n---\nx').n.checkedDate).toBe('2025-02-02');
    expect(parse('x').n.checkedDate).toBe('2030-05-05'); // mtime
    expect(parse('x', { mtimeMs: NOW + 1e9 }).n.checkedDate).toBe('2031-06-01'); // clamped to now
    expect(parse('x', { mtimeMs: 0 }).n.checkedDate).toBeNull(); // unknown
  });
});

