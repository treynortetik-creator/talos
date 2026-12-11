import { describe, expect, it } from 'vitest';
import { parseNote, type ParseMeta } from '../../src/import/parse.ts';
import { counts, NOW } from './util.ts';

const meta = (over: Partial<ParseMeta> = {}): ParseMeta => ({ fileName: 'Glaze notes.md', mtimeMs: Date.parse('2030-05-05T10:00:00Z'), birthtimeMs: Date.parse('2030-01-01T00:00:00Z'), now: NOW, ...over });
const parse = (text: string, over: Partial<ParseMeta> = {}) => { const c = counts(); return { n: parseNote(text, meta(over), c), c }; };

describe('title', () => {
  it('frontmatter title wins', () => expect(parse('---\ntitle: Real Title\n---\n# Other\nbody').n.title).toBe('Real Title'));
  it('else the first line H1', () => {
    const { n, c } = parse('# Heading Title\n\nbody text');
    expect(n.title).toBe('Heading Title');
    expect(n.body).toBe('# Heading Title\n\nbody text'); // the body is exactly as written: the H1 stays
    expect(c.title_from_h1).toBe(1);
  });
  it('H1 that is not the first line is not a title; file name is used', () => {
    const { n, c } = parse('intro\n\n# Later heading\nmore');
    expect(n.title).toBe('Glaze notes');
    expect(n.body).toBe('intro\n\n# Later heading\nmore');
    expect(c.title_from_file).toBe(1);
  });
  it('the H1 is never removed from the body, equal to the title or not', () => {
    expect(parse('---\ntitle: Same\n---\n# Same\nbody').n.body).toBe('# Same\nbody');
    expect(parse('---\ntitle: One\n---\n# Two\nbody').n.body).toBe('# Two\nbody');
  });
  it('an H1-only note keeps its H1 as the body', () => expect(parse('# Only a heading').n.body).toBe('# Only a heading'));
  it('H1 first line after frontmatter and a blank line counts as first', () => expect(parse('---\naliases: [a]\n---\n\n# Hi\nx').n.title).toBe('Hi'));
  it('strips closing hashes; ## is not an H1; empty H1 is not a title', () => {
    expect(parse('# Hi ##\nx').n.title).toBe('Hi');
    expect(parse('## Hi\nx').n.title).toBe('Glaze notes');
    expect(parse('#\nx').n.title).toBe('Glaze notes');
  });
  it('file name stem is NFC, .md removed, control and bidi characters removed', () => {
    expect(parse('x', { fileName: 'Café.md' }).n.title).toBe('Café');
    expect(parse('---\ntitle: "A\\u202eB\\nC"\n---\nx').n.title).toBe('AB C');
  });
  it('very long titles are cut and counted', () => {
    const { n, c } = parse(`---\ntitle: ${'x'.repeat(500)}\n---\nbody`);
    expect([...n.title]).toHaveLength(200);
    expect(c.title_truncated).toBe(1);
  });
});

describe('line endings, BOM, empty', () => {
  it('CRLF frontmatter is read; the body keeps its line endings exactly (CRLF and lone CR)', () => {
    const { n } = parse('---\r\ntitle: T\r\naliases: [a, b]\r\n---\r\nline1\r\nline2\rline3');
    expect(n.title).toBe('T');
    expect(n.aliases).toEqual(['a', 'b']);
    expect(n.body).toBe('line1\r\nline2\rline3');
  });
  it('an H1 with CRLF is still found as the title', () => expect(parse('# Title\r\n\r\ntext').n.title).toBe('Title'));
  it('a BOM at the start is ignored', () => expect(parse('﻿---\ntitle: T\n---\nx').n.title).toBe('T'));
  it('empty input gives an empty body, never a crash', () => {
    const { n } = parse('');
    expect(n.body).toBe('');
    expect(n.title).toBe('Glaze notes');
  });
  it('nothing is trimmed from the body', () => {
    expect(parse('a\n\n  b  \n\n\n').n.body).toBe('a\n\n  b  \n\n\n');
    expect(parse('---\ntitle: T\n---\n\n  indented\n').n.body).toBe('\n  indented\n');
  });
  it('a frontmatter-only file has an empty body (it is not "empty" for the plan)', () => expect(parse('---\ntitle: T\n---').n.body).toBe(''));
});

describe('frontmatter subset', () => {
  it('quoted, single quoted, plain, comments', () => {
    const fm = `---\ntitle: 'It''s here' # note\naliases: "He said \\"hi\\""\n---\nx`;
    const { n } = parse(fm);
    expect(n.title).toBe("It's here");
    expect(n.aliases).toEqual(['He said "hi"']);
  });
  it('aliases: inline list, block list, string, and the key alias', () => {
    expect(parse('---\naliases: [One, "Two, too", \'Three\']\n---\nx').n.aliases).toEqual(['One', 'Two, too', 'Three']);
    expect(parse('---\naliases:\n  - One\n  - "Two"\n---\nx').n.aliases).toEqual(['One', 'Two']);
    expect(parse('---\naliases:\n- One\n- Two\n---\nx').n.aliases).toEqual(['One', 'Two']);
    expect(parse('---\nalias: Single Name\n---\nx').n.aliases).toEqual(['Single Name']);
    expect(parse('---\naliases: A, B\n---\nx').n.aliases).toEqual(['A', 'B']);
    expect(parse('---\naliases: "A, B"\n---\nx').n.aliases).toEqual(['A, B']);
  });
  it('aliases are cleaned: deduped case-insensitively, equal-to-title dropped, empties dropped, capped', () => {
    const many = Array.from({ length: 30 }, (_, i) => `a${i}`).join(', ');
    const { n, c } = parse(`---\ntitle: Glaze\naliases: [glaze, Mix, mix, "", MIX, ${many}]\n---\nx`);
    expect(n.aliases.slice(0, 2)).toEqual(['Mix', 'a0']);
    expect(n.aliases).toHaveLength(20);
    expect(c.aliases_dropped).toBeGreaterThan(0);
  });
  it('dates: created/date and updated/modified, date-only and ISO', () => {
    const a = parse('---\ncreated: 2024-03-01\nupdated: 2024-03-05T10:30:00Z\n---\nx').n;
    expect([a.fmCreated, a.fmUpdated]).toEqual(['2024-03-01T00:00:00.000Z', '2024-03-05T10:30:00.000Z']);
    const b = parse('---\ndate: 2024-03-01 08:00\nmodified: 2024-03-02T08:00:00+02:00\n---\nx').n;
    expect([b.fmCreated, b.fmUpdated]).toEqual(['2024-03-01T08:00:00.000Z', '2024-03-02T06:00:00.000Z']);
    expect(parse('---\ncreated: "2024-03-01"\n---\nx').n.fmCreated).toBe('2024-03-01T00:00:00.000Z');
  });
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
  it('file times in the future are clamped to now; created never after updated', () => {
    const n = parse('x', { mtimeMs: NOW + 1e9, birthtimeMs: NOW + 2e9 }).n;
    expect(Date.parse(n.updated)).toBe(NOW);
    expect(Date.parse(n.created)).toBeLessThanOrEqual(Date.parse(n.updated));
    const m = parse('---\ncreated: 2030-06-01\n---\nx', { mtimeMs: Date.parse('2030-01-01T00:00:00Z') }).n;
    expect(Date.parse(m.updated)).toBeGreaterThanOrEqual(Date.parse(m.created));
  });
  it('birthtime of zero falls back to mtime', () => expect(parse('x', { birthtimeMs: 0 }).n.created).toBe('2030-05-05T10:00:00.000Z'));
  it('tags are ignored and counted; other keys counted', () => {
    const { n, c } = parse('---\ntags: [a, b]\ncssclass: wide\nstatus: draft\n---\nx');
    expect(n.title).toBe('Glaze notes');
    expect(c.tags_ignored).toBe(1);
    expect(c.fm_dropped_notes).toBe(1);
    expect(c.fm_dropped_keys).toBe(2); // cssclass and status: draft
  });
  it('things not understood are kept out and counted, never a crash', () => {
    const fm = [
      '---', 'title: Fine', 'nested:', '  a: 1', '  b: 2', 'block: |', '  line one', '  line two', 'anchor: &x value', 'ref: *x', 'tagged: !!str v',
      'flow: {a: 1}', 'bad quote: "never closed', 'list: [a, [b]]', 'bad: : :', '\tstray', '---', 'body'].join('\n');
    const { n, c } = parse(fm);
    expect(n.title).toBe('Fine');
    expect(n.body).toBe(fm); // F3: something in the block was not understood, so the whole file stays as the body
    expect(c.fm_unknown).toBeGreaterThanOrEqual(8);
  });
  it('no prototype pollution from __proto__, constructor, prototype keys', () => {
    const before = Object.getPrototypeOf({}).polluted;
    const { n, c } = parse('---\n__proto__: x\nconstructor: y\nprototype: z\n__proto__:\n  polluted: yes\ntitle: Ok\n---\nbody');
    expect(({} as Record<string, unknown>).polluted).toBe(before);
    expect(Object.keys(n)).not.toContain('polluted');
    expect(n.title).toBe('Ok');
    expect(c.fm_unknown).toBeGreaterThanOrEqual(3);
  });
  it('duplicate keys: first wins, counted', () => {
    const { n, c } = parse('---\ntitle: First\ntitle: Second\n---\nx');
    expect(n.title).toBe('First');
    expect(c.fm_unknown).toBe(1);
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
  it('closing with ... works; a block with no key line is not frontmatter', () => {
    expect(parse('---\ntitle: T\n...\nbody').n.title).toBe('T');
    expect(parse('---\n---\nbody').n.body).toBe('---\n---\nbody');
  });
  it('B6: a list item or a heading before the first key means this is not frontmatter; nothing is lost', () => {
    for (const t of ['---\n- item\ntitle: x\n---\nrest', '---\n# Heading\ntitle: x\n---\nrest', '---\n\n- a\n- b\n---\nrest', '---\ntext only\n---\nrest']) {
      const { n, c } = parse(t);
      expect(n.body).toBe(t);
      expect(c.fm_rejected).toBe(1);
    }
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
  it('values that look like code are plain text and are never evaluated', () => {
    const { n } = parse('---\ntitle: ${process.exit(1)}\naliases: [constructor, __proto__, toString]\n---\nx');
    expect(n.title).toBe('${process.exit(1)}');
    expect(n.aliases).toEqual(['constructor', '__proto__', 'toString']);
  });
  it('huge frontmatter does not hang', () => {
    const lines = Array.from({ length: 20000 }, (_, i) => `k${i}: v`).join('\n');
    const t = `---\n${lines}\n---\nbody`;
    expect(parse(t).n.body).toBe(t); // none of those keys is one we know: the header stays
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
  it('H1 after a rejected block (not YAML) is not taken: it is just text', () => {
    expect(parse('---\nprose only\n---\n# Heading').n.title).toBe('Glaze notes');
  });
  it('an invalid or future date keeps the block in the body', () => {
    for (const d of ['2024-13-45', 'yesterday', '2999-01-01']) {
      const t = `---\ntitle: T\ncreated: ${d}\n---\nbody`;
      expect(parse(t).n.body).toBe(t);
    }
  });
  it('a title that is a list keeps the block', () => {
    const t = '---\ntitle: [a, b]\n---\nbody';
    expect(parse(t).n.body).toBe(t);
  });
  it('any # comment line or trailing # side note keeps the block', () => {
    for (const t of ['---\n# a comment\ntitle: T\n---\nbody', '---\ntitle: T\n# a comment\n---\nbody', '---\ntitle: T # side note\n---\nbody', '---\ntags: [a] # why\n---\nbody']) {
      expect(parse(t).n.body).toBe(t);
    }
    // a # inside quotes is just text
    expect(parse('---\ntitle: "T # one"\n---\nbody').n.body).toBe('body');
  });
});

describe('F3: a cleanly formed header comes off the body; anything else stays', () => {
  it('unread keys are dropped and counted when the header is clean', () => {
    const t = '---\ntitle: Real\naliases: [a]\nupdated: 2025-02-02\nstatus: draft\ntype: note\nWord: kept\n---\nbody';
    const { n, c } = parse(t);
    expect(n.body).toBe('body');
    expect(n.title).toBe('Real');
    expect(n.aliases).toEqual(['a']);
    expect(n.fmUpdated).toBe('2025-02-02T00:00:00.000Z');
    expect([c.fm_dropped_notes, c.fm_dropped_keys]).toEqual([1, 3]); // status, type, Word
  });
  it('status or type alone make a header ours; a header with no key we know stays whole', () => {
    expect(parse('---\nstatus: draft\n---\nbody').n.body).toBe('body');
    expect(parse('---\ntype: person\n---\nbody').n.body).toBe('body');
    for (const t of ['---\nauthor: Someone\nteam: x\n---\nbody', '---\nFlour: 500 g\nSugar: 200 g\n---\nmix', '---\nPhone: 555 0100\nEmail: alex@example.com\n---\ncard', '---\nQ: what?\nA: that\n---\nfaq', '---\nShopping:\n- milk\n- eggs\n---\nlist']) {
      const { n, c } = parse(t);
      expect(n.body).toBe(t);
      expect([c.fm_dropped_notes, c.fm_dropped_keys]).toEqual([0, 0]); // nothing came off, so nothing is counted as dropped
    }
  });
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
  it('block scalars, nested maps, duplicate keys and unreadable values keep the file whole', () => {
    for (const t of ['---\ntitle: T\nnotes: |\n  text\n---\nbody', '---\ntitle: T\nmeta:\n  a: 1\n---\nbody', '---\ntitle: |\n  two\n  lines\n---\nbody', '---\ntitle: T\ntitle: U\n---\nbody', '---\ntitle: T\nx: {a: 1}\n---\nbody']) {
      expect(parse(t).n.body).toBe(t);
    }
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

describe('mapped header keys: cuts, conflicts, comments, superseded_by forms', () => {
  it('source_date and sourced both present and different keep the header; the same is fine', () => {
    const t = '---\nsource_date: 2025-01-01\nsourced: 2025-02-02\n---\nx';
    expect(parse(t).n.body).toBe(t);
    expect(parse('---\nsource_date: 2025-01-01\nsourced: 2025-01-01\n---\nx').n.body).toBe('x');
  });
  it('a # after a quoted start is a comment; a # inside quotes, or without a space before it, is not', () => {
    for (const t of ['---\ntitle: "T" # note\n---\nx', '---\ntitle: It\'s a "test" # note\n---\nx', '---\ntitle: T\naliases: [a] # note\n---\nx']) expect(parse(t).n.body).toBe(t);
    expect(parse('---\ntitle: "T # one"\n---\nx').n.body).toBe('x');
    expect(parse('---\ntitle: T\nsource: http://x.test/#frag\n---\nx').n.body).toBe('x');
    expect(parse('---\ntitle: T\naliases:\n  - "a # b"\n---\nx').n.body).toBe('x');
  });
  it('superseded_by none, false, no, n/a, -, null is empty', () => {
    for (const v of ['none', 'None', 'false', 'no', 'n/a', '-', 'null', '""']) expect(parse(`---\ntitle: T\nsuperseded_by: ${v}\n---\nx`).n.superseded).toBe(false);
  });
  it('superseded_by as a wikilink, a one-item list or a block list is superseded', () => {
    for (const fm of ['superseded_by: [[New note]]', 'superseded_by: [New]', 'superseded_by: [[New note]], [[Other]]', 'superseded_by:\n  - New note']) {
      const { n } = parse(`---\ntitle: T\n${fm}\n---\nx`);
      expect(n.superseded).toBe(true);
      expect(n.body.endsWith('x')).toBe(true);
      expect(n.body.startsWith('---')).toBe(false); // the header came off
    }
    expect(parse('---\ntitle: T\nsuperseded_by: []\n---\nx').n.superseded).toBe(false);
  });
  it('status "superseded by X" or deprecated is not superseded', () => {
    for (const v of ['superseded by New', 'deprecated', 'obsolete']) expect(parse(`---\nstatus: ${v}\n---\nx`).n.superseded).toBe(false);
  });
});

describe('a long description and source go into the body: nothing is cut', () => {
  const sentence = (n: number) => `${'word '.repeat(n).trim()}.`;
  it('a description of 280 characters or less is the one line and the body is untouched', () => {
    const d = 'd'.repeat(280);
    const { n, c } = parse(`---\ndescription: ${d}\n---\nbody`);
    expect(n.oneLine).toBe(d);
    expect(n.body).toBe('body');
    expect(c.fm_description_to_body).toBe(0);
  });
  it('a longer description: the one line is its first sentence, the full text is the first paragraph of the body', () => {
    const d = `First sentence here. ${sentence(80)}`;
    expect(d.length).toBeGreaterThan(280);
    const { n, c } = parse(`---\ntitle: T\ndescription: ${d}\n---\nbody`);
    expect(n.oneLine).toBe('First sentence here.');
    expect(n.body).toBe(`${d}\n\nbody`);
    expect(c.fm_description_to_body).toBe(1);
    expect(c.fm_kept_in_body).toBe(0); // the header came off
  });
  it('a first sentence longer than 280 is cut at a word boundary with an ellipsis, within 280', () => {
    const d = sentence(120);
    const { n } = parse(`---\ndescription: ${d}\n---\nbody`);
    expect([...n.oneLine!].length).toBeLessThanOrEqual(280);
    expect(n.oneLine!.endsWith('\u2026')).toBe(true);
    expect(d.startsWith(n.oneLine!.slice(0, -1).trimEnd())).toBe(true);
    expect(n.oneLine!.slice(0, -1)).toMatch(/word$/); // cut between words
    expect(n.body).toBe(`${d}\n\nbody`);
  });
  it('no sentence end at all: cut at a word boundary', () => {
    const d = 'word '.repeat(120).trim();
    const { n } = parse(`---\ndescription: ${d}\n---\nx`);
    expect(n.oneLine!.endsWith('\u2026')).toBe(true);
    expect([...n.oneLine!].length).toBeLessThanOrEqual(280);
  });
  it('a source over 120: the full text is a "Source:" line in the body after the description paragraph (or first)', () => {
    const src = `The kiln manual ${'chapter '.repeat(30).trim()}`;
    expect(src.length).toBeGreaterThan(120);
    const both = parse(`---\ndescription: ${sentence(80)}\nsource: ${src}\n---\nbody`);
    expect(both.n.body).toBe(`${sentence(80)}\n\nSource: ${src}\n\nbody`);
    expect([both.c.fm_description_to_body, both.c.fm_source_to_body]).toEqual([1, 1]);
    const only = parse(`---\nsource: ${src}\n---\nbody`);
    expect(only.n.body).toBe(`Source: ${src}\n\nbody`);
    expect(only.n.source).toBe(src);
    expect(parse(`---\nsource: ${'s'.repeat(120)}\n---\nbody`).n.body).toBe('body'); // 120 stays in the label only
  });
  it('an empty body gets no trailing blank paragraph', () => expect(parse(`---\ndescription: ${sentence(80)}\n---\n`).n.body).toBe(sentence(80)));
  it('when the header stays in the body nothing is added (the text is already there), the one line is still taken', () => {
    const t = `---\ndescription: ${sentence(80)}\nnotes: |\n  x\n---\nbody`;
    const { n, c } = parse(t);
    expect(n.body).toBe(t);
    expect(n.oneLine).toBe(sentence(80).length <= 280 ? sentence(80) : n.oneLine);
    expect([c.fm_description_to_body, c.fm_source_to_body]).toEqual([0, 0]);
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

describe('why a header stayed in the body (counted per note)', () => {
  const causes = (t: string) => { const { c } = parse(t); return { comment: c.fm_unknown_comment, nested: c.fm_unknown_nested_map, block: c.fm_unknown_block_scalar, listTitle: c.fm_unknown_list_title, badDate: c.fm_unknown_bad_date, other: c.fm_unknown_other, noKnown: c.fm_kept_no_known_key, oddKey: c.fm_kept_odd_key, longUnread: c.fm_kept_long_unread, kept: c.fm_kept_in_body }; };
  const zero = { comment: 0, nested: 0, block: 0, listTitle: 0, badDate: 0, other: 0, noKnown: 0, oddKey: 0, longUnread: 0, kept: 1 };
  it('a comment', () => expect(causes('---\ntitle: T # note\n---\nx')).toEqual({ ...zero, comment: 1 }));
  it('a nested map', () => expect(causes('---\ntitle: T\nmeta:\n  a: 1\n---\nx')).toEqual({ ...zero, nested: 1 }));
  it('a block scalar', () => expect(causes('---\ntitle: T\nnotes: |\n  text\n---\nx')).toEqual({ ...zero, block: 1 }));
  it('a list title', () => expect(causes('---\ntitle: [a, b]\n---\nx')).toEqual({ ...zero, listTitle: 1 }));
  it('a bad date', () => expect(causes('---\ntitle: T\ncreated: 2024-13-45\n---\nx')).toEqual({ ...zero, badDate: 1 }));
  it('other: an anchor, a duplicate key, a malformed mapped value', () => {
    expect(causes('---\ntitle: T\nk: &a v\n---\nx')).toEqual({ ...zero, other: 1 });
    expect(causes('---\ntitle: T\ntitle: U\n---\nx')).toEqual({ ...zero, other: 1 });
    expect(causes('---\ntitle: T\nstale_after: soon\n---\nx')).toEqual({ ...zero, other: 1 });
  });
  it('no known key, an odd key, a long unread value', () => {
    expect(causes('---\nFlour: 500 g\n---\nx')).toEqual({ ...zero, noKnown: 1 });
    expect(causes('---\ntitle: T\nFlour mix: 500 g\n---\nx')).toEqual({ ...zero, oddKey: 1 });
    expect(causes(`---\ntitle: T\nnote: ${'w'.repeat(201)}\n---\nx`)).toEqual({ ...zero, longUnread: 1 });
  });
  it('several causes in one header are each counted once; fm_unknown stays the total of unreadable lines', () => {
    const { c } = parse('---\ntitle: [a]\nm:\n  a: 1\n  b: 2\nn: |\n  t\n---\nx');
    expect([c.fm_unknown_list_title, c.fm_unknown_nested_map, c.fm_unknown_block_scalar, c.fm_kept_in_body]).toEqual([1, 1, 1, 1]);
    expect(c.fm_unknown).toBe(2);
  });
  it('a header that came off counts none of them', () => expect(causes('---\ntitle: T\nstatus: draft\n---\nx')).toEqual({ ...zero, kept: 0 }));
});

describe('header keys whose value is only wiki links go into the body', () => {
  it('an inline link: one line "Key: [[A]]", the header comes off, counted', () => {
    const { n, c } = parse('---\ntitle: T\nup: [[Home]]\n---\nbody');
    expect(n.body).toBe('up: [[Home]]\n\nbody');
    expect(c.fm_links_to_body).toBe(1);
    expect(c.fm_kept_in_body).toBe(0);
    expect(c.fm_other_wikilink).toBe(0);
  });
  it('the key is as written; links stay exactly as written, alias and heading forms too', () => {
    expect(parse('---\ntitle: T\nRelated-To: [[A]], [[B|alias]], [[C#h]] [[D]]\n---\nbody').n.body).toBe('Related-To: [[A]], [[B|alias]], [[C#h]], [[D]]\n\nbody');
  });
  it('a block list and a quoted flow list of links', () => {
    expect(parse('---\ntitle: T\nrelated:\n  - [[A]]\n  - "[[B]]"\n---\nbody').n.body).toBe('related: [[A]], [[B]]\n\nbody');
    expect(parse('---\ntitle: T\nrelated: ["[[A]]", "[[B]]"]\n---\nbody').n.body).toBe('related: [[A]], [[B]]\n\nbody');
    expect(parse('---\ntitle: T\nup: "[[Home]]"\n---\nbody').n.body).toBe('up: [[Home]]\n\nbody');
  });
  it('one line per key, in header order, after the description paragraph and Source line, before the body', () => {
    const d = `Opening sentence. ${'more words '.repeat(40).trim()}.`;
    const so = `A source ${'with many words '.repeat(12).trim()}`;
    const { n, c } = parse(`---\ntitle: T\nup: [[Home]]\ndescription: ${d}\nrelated: [[A]], [[B]]\nsource: ${so}\n---\nbody`);
    expect(n.body).toBe(`${d}\n\nSource: ${so}\n\nup: [[Home]]\nrelated: [[A]], [[B]]\n\nbody`);
    expect([c.fm_description_to_body, c.fm_source_to_body, c.fm_links_to_body]).toEqual([1, 1, 1]);
  });
  it('an empty body gets no trailing blank paragraph', () => expect(parse('---\ntitle: T\nup: [[Home]]\n---\n').n.body).toBe('up: [[Home]]'));
  it('a value mixing links and other text keeps the header (fm_other_wikilink); nothing is added', () => {
    for (const v of ['see [[A]]', '[[A]] and more', '[[A]], text', '[[A]] [[B]] plain']) {
      const t = `---\ntitle: T\nrelated: ${v}\n---\nbody`;
      const { n, c } = parse(t);
      expect(n.body).toBe(t);
      expect([c.fm_other_wikilink, c.fm_links_to_body, c.fm_kept_in_body]).toEqual([1, 0, 1]);
    }
    const list = '---\ntitle: T\nrelated:\n  - [[A]]\n  - plain\n---\nbody';
    expect(parse(list).n.body).toBe(list);
    expect(parse('---\ntitle: T\nrelated: [a, [[B]]]\n---\nbody').n.body).toBe('---\ntitle: T\nrelated: [a, [[B]]]\n---\nbody');
  });
  it('a quoted link value whose decoded text has control, line-separator or bidi characters counts as mixed (the header stays)', () => {
    for (const esc of ['\\u2028', '\\u2029', '\\n', '\\u0007', '\\u202e', '\\u2066', '\\u200f']) {
      const t = `---\ntitle: T\nup: "[[A]]${esc}"\n---\nbody`;
      const { n, c } = parse(t);
      expect(n.body).toBe(t);
      expect([c.fm_other_wikilink, c.fm_links_to_body]).toEqual([1, 0]);
    }
    expect(parse('---\ntitle: T\nup: "[[A]]\\t[[B]]"\n---\nbody').n.body).toBe('up: [[A]], [[B]]\n\nbody'); // a tab is a separator
  });
  it('tags and tag are skipped: not a body line, not mixed', () => {
    for (const fm of ['tags: [[A]]', 'tag: "[[A]]"', 'tags:\n  - [[A]]']) {
      const { n, c } = parse(`---\ntitle: T\n${fm}\n---\nbody`);
      expect(n.body).toBe('body');
      expect([c.fm_links_to_body, c.fm_other_wikilink]).toEqual([0, 0]);
    }
  });
  it('a links-only value is exempt from the 200-character cap for unread keys; other long values are not', () => {
    const links = Array.from({ length: 20 }, (_, i) => `[[Note number ${i}]]`).join(', ');
    expect(links.length).toBeGreaterThan(200);
    const { n, c } = parse(`---\ntitle: T\nrelated: ${links}\n---\nbody`);
    expect(n.body).toBe(`related: ${links}\n\nbody`);
    expect(c.fm_kept_long_unread).toBe(0);
    const t = `---\ntitle: T\nnote: ${'w'.repeat(201)}\n---\nbody`;
    expect(parse(t).n.body).toBe(t);
  });
  it('status: [[Done]] is a link line and does not archive', () => {
    const { n } = parse('---\ntitle: T\nstatus: [[Done]]\n---\nbody');
    expect(n.body).toBe('status: [[Done]]\n\nbody');
    expect(n.superseded).toBe(false);
    expect(parse('---\ntitle: T\nstatus: [[Superseded]]\n---\nbody').n.superseded).toBe(false);
  });
  it('link keys are not counted as dropped keys', () => {
    const { c } = parse('---\ntitle: T\nup: [[Home]]\ntype: note\n---\nbody');
    expect([c.fm_dropped_notes, c.fm_dropped_keys, c.fm_links_to_body]).toEqual([1, 1, 1]);
  });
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

describe('what "other" was: causes inside fm_unknown_other (counted once per note)', () => {
  const sub = (t: string) => {
    const { c } = parse(t);
    const names = ['fm_other_unreadable_line', 'fm_other_duplicate_key', 'fm_other_mapped_description', 'fm_other_mapped_source', 'fm_other_mapped_stale_after', 'fm_other_mapped_source_date',
      'fm_other_mapped_status', 'fm_other_colon_in_value', 'fm_other_tab', 'fm_other_no_space_after_colon', 'fm_other_wikilink', 'fm_other_flow_map', 'fm_other_special_start', 'fm_other_misc'] as const;
    return { other: c.fm_unknown_other, got: names.filter((n) => c[n] > 0) };
  };
  it('a wikilink value, a flow map, an anchor or tag, a colon inside a plain value', () => {
    expect(sub('---\ntitle: T\nrelated: [[Note]] and more\n---\nx')).toEqual({ other: 1, got: ['fm_other_wikilink'] });
    expect(sub('---\ntitle: T\nrelated: see [[Note]]\n---\nx')).toEqual({ other: 1, got: ['fm_other_wikilink'] });
    expect(sub('---\ntitle: T\nx: {a: 1}\n---\nx')).toEqual({ other: 1, got: ['fm_other_flow_map'] });
    expect(sub('---\ntitle: T\nk: &a v\n---\nx')).toEqual({ other: 1, got: ['fm_other_special_start'] });
    expect(sub('---\ntitle: T\nnote: has : colon inside\n---\nx')).toEqual({ other: 1, got: ['fm_other_colon_in_value'] });
  });
  it('a duplicate key', () => expect(sub('---\ntitle: T\ntitle: U\n---\nx')).toEqual({ other: 1, got: ['fm_other_duplicate_key'] }));
  it('a malformed mapped value, by key', () => {
    expect(sub('---\ntitle: T\nstale_after: soon\n---\nx').got).toEqual(['fm_other_mapped_stale_after']);
    expect(sub('---\ntitle: T\ndescription: [a]\n---\nx').got).toEqual(['fm_other_mapped_description']);
    expect(sub('---\ntitle: T\nsource: [a]\n---\nx').got).toEqual(['fm_other_mapped_source']);
    expect(sub('---\ntitle: T\nsource_date: yesterday\n---\nx').got).toEqual(['fm_other_mapped_source_date']);
    expect(sub('---\ntitle: T\nsource_date: 2025-01-01\nsourced: 2025-02-02\n---\nx').got).toEqual(['fm_other_mapped_source_date']);
    expect(sub('---\ntitle: T\nstatus: [x]\n---\nx').got).toEqual(['fm_other_mapped_status']);
    expect(sub('---\ntitle: T\nstale_after: soon\n---\nx').other).toBe(1);
  });
  it('tabs and a missing space after the colon are named when they are in the unreadable part', () => {
    expect(sub('---\ntitle: T\nk: v\n\tindented\n---\nx').got).toEqual(['fm_other_tab']);
    expect(sub('---\ntitle: T\nk: v\n  a:1\n---\nx').got).toEqual(['fm_other_no_space_after_colon']);
    expect(sub('---\ntitle: T\nk: v\n  more text\n---\nx').got).toEqual(['fm_other_misc']);
  });
  it('a header that stayed for another reason has no "other" causes; fm_unknown_other is the number of notes with one', () => {
    expect(sub('---\ntitle: T\nmeta:\n  a: 1\n---\nx')).toEqual({ other: 0, got: [] });
    expect(sub('---\ntitle: T # c\n---\nx')).toEqual({ other: 0, got: [] });
  });
});

describe('mapped header keys', () => {
  it('description -> one line: single line, trimmed', () => {
    const { n, c } = parse('---\ndescription: "  A  clay\\nnote  "\n---\nx');
    expect(n.oneLine).toBe('A clay note');
    expect(c.fm_description).toBe(1);
    expect(parse('---\ntitle: T\n---\nx').n.oneLine).toBeNull();
  });
  it('stale_after -> a clean date (a future date is fine); source; source_date or sourced', () => {
    const { n, c } = parse('---\nstale_after: 2999-03-04\nsource: The kiln manual\nsourced: 2025-02-03\n---\nx');
    expect(n.staleAfter).toBe('2999-03-04');
    expect(n.source).toBe('The kiln manual');
    expect(n.sourceDate).toBe('2025-02-03');
    expect([c.fm_stale_after, c.fm_source, c.fm_source_date]).toEqual([1, 1, 1]);
    expect(parse('---\nsource_date: 2025-05-06T10:00:00Z\n---\nx').n.sourceDate).toBe('2025-05-06');
  });
  it('status superseded or archived (any case) or a non-empty superseded_by: superseded', () => {
    for (const fm of ['status: superseded', 'status: Archived', 'status: "SUPERSEDED"', 'superseded_by: new-note', 'superseded_by: "[[New]]"']) {
      const { n, c } = parse(`---\n${fm}\n---\nx`);
      expect(n.superseded).toBe(true);
      expect(n.body).toBe(fm.includes('[[') ? `superseded_by: ${fm.match(/\[\[[^\]]+\]\]/)![0]}\n\nx` : 'x'); // a link is kept in the body
      expect(c.fm_superseded).toBe(1);
    }
    for (const fm of ['status: draft', 'status: active', 'superseded_by:', 'superseded_by: ""']) expect(parse(`---\n${fm}\n---\nx`).n.superseded).toBe(false);
  });
  it('a malformed value of a mapped key keeps the block in the body', () => {
    for (const fm of ['description: [a, b]', 'stale_after: soon', 'stale_after: 2025-13-01', 'source: [a]', 'source_date: yesterday', 'sourced: 2025-02-30', 'status: [x]']) {
      const t = `---\n${fm}\n---\nx`;
      expect(parse(t).n.body).toBe(t);
    }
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

describe('people and project notes (suggestion count only)', () => {
  it('type or tags person/people/project mark a note', () => {
    expect(parse('---\ntype: person\n---\nx').n.peopleProject).toBe(true);
    expect(parse('---\ntype: Project\n---\nx').n.peopleProject).toBe(true);
    expect(parse('---\ntags: [clay, "#people"]\n---\nx').n.peopleProject).toBe(true);
    expect(parse('---\ntags:\n  - project/kiln\n---\nx').n.peopleProject).toBe(true);
    expect(parse('---\ntags: people, misc\n---\nx').n.peopleProject).toBe(true);
    expect(parse('---\ntype: recipe\ntags: [clay]\n---\nx').n.peopleProject).toBe(false);
    expect(parse('plain').n.peopleProject).toBe(false);
  });
});
