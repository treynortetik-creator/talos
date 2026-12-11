import { describe, expect, it } from 'vitest';
import { MAX_CHARS, MAX_NODES, httpsOnly, parseRich, type Block, type Inline } from '#lib/richtext.ts';

const flat = (i: Inline[]): string => i.map((n) => (n.t === 'text' ? n.v : flat(n.c))).join('');
const links = (blocks: Block[]): string[] => {
  const out: string[] = [];
  const walk = (i: Inline[]) => i.forEach((n) => (n.t === 'link' ? (out.push(n.href), walk(n.c)) : n.t === 'bold' ? walk(n.c) : 0));
  for (const b of blocks) {
    if (b.t === 'ul') b.items.forEach(walk);
    else if (b.t === 'quote') b.lines.forEach(walk);
    else if (b.t !== 'cut') walk(b.c);
  }
  return out;
};

describe('page text: what it can become', () => {
  it('reads headings, paragraphs, bold, lists, quotes and https links', () => {
    const b = parseRich('Intro **bold** and [a link](https://example.test/x).\n\n## What was said\n\n> "Nine to three."\n> Someone, chat.\n\n- one\n- two');
    expect(b.map((x) => x.t)).toEqual(['p', 'h', 'quote', 'ul']);
    expect(links(b)).toEqual(['https://example.test/x']);
    const p = b[0] as Extract<Block, { t: 'p' }>;
    expect(p.c.map((n) => n.t)).toEqual(['text', 'bold', 'text', 'link', 'text']);
    expect((b[2] as Extract<Block, { t: 'quote' }>).lines).toHaveLength(2);
    expect((b[3] as Extract<Block, { t: 'ul' }>).items).toHaveLength(2);
  });

  it('keeps heading levels to h2 and h3 (the page title is the only h1)', () => {
    const b = parseRich('# a\n\n## b\n\n### c\n\n###### d');
    expect(b.map((x) => (x.t === 'h' ? x.level : 0))).toEqual([2, 2, 3, 3]);
  });

  it('is only ever text, bold, link: raw HTML stays as visible text', () => {
    const b = parseRich('<script>alert(1)</script> <img src=x onerror=alert(1)> **<b>x</b>**');
    const p = b[0] as Extract<Block, { t: 'p' }>;
    expect(flat(p.c)).toBe('<script>alert(1)</script> <img src=x onerror=alert(1)> <b>x</b>');
  });

  it.each([
    ['javascript', '[x](javascript:alert(1))'],
    ['JaVaScRiPt', '[x](JaVaScRiPt:alert(1))'],
    ['tab inside', '[x](java\tscript:alert(1))'],
    ['data', '[x](data:text/html;base64,PHNjcmlwdD4=)'],
    ['http', '[x](http://example.test)'],
    ['relative', '[x](/page/1)'],
    ['protocol relative', '[x](//evil.test)'],
    ['mailto', '[x](mailto:alex@example.com)'],
    ['file', '[x](file:///etc/passwd)'],
    ['credentials', '[x](https://user:pw@example.com)'],
    ['empty', '[x]()'],
    ['space', '[x]( https://example.test)'],
    ['backslash host', '[x](https:\\\\evil.test)'],
  ])('makes no link from %s', (_n, text) => {
    const b = parseRich(text);
    expect(links(b)).toEqual([]);
    expect(flat((b[0] as Extract<Block, { t: 'p' }>).c)).toContain('x');
  });

  it('handles nesting: bold in a link, a link in bold, never a link in a link', () => {
    expect(links(parseRich('[**b**](https://a.test)'))).toEqual(['https://a.test/']);
    expect(links(parseRich('**[b](https://a.test)**'))).toEqual(['https://a.test/']);
    expect(links(parseRich('[x [y](https://in.test)](https://out.test)'))).toHaveLength(1);
    const q = parseRich('> > nested quote');
    expect(q[0]?.t).toBe('quote');
  });

  it('leaves unclosed marks as the text they were typed as', () => {
    expect(flat((parseRich('**never closed')[0] as Extract<Block, { t: 'p' }>).c)).toBe('**never closed');
    expect(flat((parseRich('[no end](https://a.test')[0] as Extract<Block, { t: 'p' }>).c)).toBe('[no end](https://a.test');
    expect(flat((parseRich('a ] b ( c ** d [')[0] as Extract<Block, { t: 'p' }>).c)).toBe('a ] b ( c ** d [');
  });

  it('survives hostile input in time proportional to its length: counted in steps, not seconds', () => {
    const n = 200_000;
    const strings: Record<string, (k: number) => string> = {
      brackets: (k) => '[x'.repeat(k / 2),
      stars: (k) => '**'.repeat(k / 2),
      openings: (k) => '[a]('.repeat(k / 4),
      openingsThenClose: (k) => '[a]('.repeat(k / 4) + ')',
      nested: (k) => '['.repeat(k / 4) + ']('.repeat(k / 4),
      listItems: (k) => '- x\n'.repeat(k / 4),
      quotes: (k) => '> '.repeat(k / 2),
      // the review's own: a mark, a long run of spaces, then words (a backtracking line pattern made this take seconds)
      headingSpaces: (k) => `# ${' '.repeat(k - 6)}x y`,
      itemSpaces: (k) => `- ${' '.repeat(k - 6)}x y`,
      headingLines: (k) => '# '.padEnd(40, ' ').concat('x y\n').repeat(k / 44),
      parens: (k) => '(('.repeat(k / 2),
      closeParens: (k) => '[a](https://x.test/'.concat(')'.repeat(k)),
      urlParens: (k) => '[a](https://x.test/a_(b)'.repeat(k / 24),
    };
    for (const [name, make] of Object.entries(strings)) {
      const small = { ops: 0 };
      const big = { ops: 0 };
      expect(() => parseRich(make(n / 2), small), name).not.toThrow();
      parseRich(make(n), big);
      expect(big.ops, `${name}: at most 12 steps for each character`).toBeLessThanOrEqual(12 * n);
      expect(big.ops / Math.max(small.ops, 1), `${name}: twice the text, about twice the steps`).toBeLessThanOrEqual(2.6);
    }
  });

  it('never cuts a page silently: past the limit the text ends with a visible line', () => {
    const b = parseRich('word '.repeat(MAX_CHARS / 5 - 10));
    expect(b.at(-1)?.t).not.toBe('cut');
    const long = parseRich('a'.repeat(MAX_CHARS + 10));
    expect(long.at(-1)).toEqual({ t: 'cut' });
    expect(long).toHaveLength(2);
  });

  it('keeps a ")" that belongs to the address', () => {
    expect(links(parseRich('[doc](https://example.test/a_(b))'))).toEqual(['https://example.test/a_(b)']);
    expect(flat((parseRich('see [doc](https://example.test/x) now')[0] as Extract<Block, { t: 'p' }>).c)).toBe('see doc now');
  });

  it('reads a heading or an item whatever spaces follow the mark', () => {
    expect(parseRich('#    wide\n\n-\tx')).toHaveLength(2);
    expect(parseRich('#nospace')[0]?.t).toBe('p');
    expect(parseRich('####### seven')[0]?.t).toBe('p');
  });

  it('a link opens at the last "[" before its "](", and the "[" before that is only text', () => {
    const b = parseRich('see [a [b](https://x.test) now');
    const p = b[0] as Extract<Block, { t: 'p' }>;
    expect(p.c.map((n) => n.t)).toEqual(['text', 'link', 'text']);
    expect(flat(p.c)).toBe('see [a b now');
    expect(links(b)).toEqual(['https://x.test/']);
    expect(flat((parseRich('[x](https://a.test) and [y](https://b.test)')[0] as Extract<Block, { t: 'p' }>).c)).toBe('x and y');
  });

  it('takes the characters that turn text around out of a link\'s words, and only there', () => {
    const b = parseRich('[click\u202Ehere\u2066x\u2069](https://x.test) and \u202Eplain');
    const p = b[0] as Extract<Block, { t: 'p' }>;
    expect(flat((p.c[0] as { c: Inline[] }).c)).toBe('clickherex');
    expect(flat(p.c)).toContain('\u202Eplain');
  });

  it('makes at most about 10,000 nodes, then ends with the same visible cut line', () => {
    const count = (b: Block[]): number => b.length + b.reduce((n, x) => n + (x.t === 'ul' ? x.items.length : x.t === 'quote' ? x.lines.length : 0), 0);
    for (const text of ['**a** '.repeat(60_000), '- x\n'.repeat(60_000), 'a\n\n'.repeat(60_000), '[a](https://x.test) '.repeat(60_000)]) {
      const stats = { ops: 0, nodes: 0 };
      const b = parseRich(text, stats);
      expect(stats.nodes, text.slice(0, 8)).toBeLessThanOrEqual(MAX_NODES + 50);
      expect(count(b), text.slice(0, 8)).toBeLessThanOrEqual(MAX_NODES + 50);
      expect(b.at(-1)).toEqual({ t: 'cut' });
    }
    expect(parseRich('a **b** c').at(-1)?.t).toBe('p');
  });

  it('a long run of marks in one paragraph does not overflow the stack', () => {
    expect(() => parseRich('[**x**](https://a.test) '.repeat(40_000))).not.toThrow();
    expect(() => parseRich(`[${'**x** '.repeat(200_000)}](nope)`)).not.toThrow();
  });

  it('httpsOnly returns the address or nothing', () => {
    expect(httpsOnly('https://example.test/a?b=1')).toBe('https://example.test/a?b=1');
    expect(httpsOnly('http://example.test')).toBeNull();
    expect(httpsOnly('javascript:alert(1)')).toBeNull();
    expect(httpsOnly('')).toBeNull();
    expect(httpsOnly(null)).toBeNull();
    expect(httpsOnly('https://user@example.com')).toBeNull();
  });
});

describe('page links: resolved by the server, never by the browser', () => {
  const A = '00000000-0000-4000-8000-000000000002';
  const B = '00000000-0000-4000-8000-000000000003';
  const map = new Map([['Refund letters', `/page/${A}`], ['Refund policy|the company policy', `/page/${B}`]]);
  const parse = (src: string, m: ReadonlyMap<string, string> = map) => parseRich(src, { ops: 0, links: m });
  const words = (src: string, m?: ReadonlyMap<string, string>): string => flat((parse(src, m)[0] as Extract<Block, { t: 'p' }>).c);
  it('with no links, [[Title]] reads as Title and [[Title|words]] as words, never as a link', () => {
    const src = 'See [[Refund letters]] and [[Refund policy|the company policy]], and **[[bold one]]**.';
    expect(flat((parseRich(src)[0] as Extract<Block, { t: 'p' }>).c)).toBe('See Refund letters and the company policy, and bold one.');
    expect(links(parseRich(src))).toEqual([]);
  });
  it('a link whose raw text is in the server\'s list becomes a link to its page: the title, or the words after |', () => {
    const b = parse('See [[Refund letters]] and [[Refund policy|the company policy]].');
    expect(links(b)).toEqual([`/page/${A}`, `/page/${B}`]);
    expect(words('See [[Refund letters]] and [[Refund policy|the company policy]].')).toBe('See Refund letters and the company policy.');
    const p = b[0] as Extract<Block, { t: 'p' }>;
    expect(p.c.filter((n) => n.t === 'link').every((n) => n.t === 'link' && n.page === true)).toBe(true);
  });
  it('one that is not in the list stays plain words, with the same look', () => {
    const b = parse('See [[Nothing here]] and [[Refund policy]] and [[refund letters]].');
    expect(links(b)).toEqual([]);
    expect(words('See [[Nothing here]] and [[Refund policy]] and [[refund letters]].')).toBe('See Nothing here and Refund policy and refund letters.');
  });
  it('the raw text must match exactly: the titles are never looked up by any other means', () => {
    expect(links(parse('[[ Refund letters ]]'))).toEqual([]);
    expect(links(parse('[[Refund policy|other words]]'))).toEqual([]);
  });
  it('works inside bold, lists and quotes; never inside another link\'s words', () => {
    expect(links(parse('**[[Refund letters]]**'))).toEqual([`/page/${A}`]);
    expect(links(parse('- [[Refund letters]]'))).toEqual([`/page/${A}`]);
    expect(links(parse('> [[Refund letters]]'))).toEqual([`/page/${A}`]);
    expect(links(parse('[see [[Refund letters]]](https://example.test/x)'))).toEqual(['https://example.test/x']);
  });
  it('a hostile title or words stay text', () => {
    const m = new Map([['<img src=x onerror=1>', `/page/${A}`]]);
    const b = parse('[[<img src=x onerror=1>]]', m);
    expect(links(b)).toEqual([`/page/${A}`]);
    expect(JSON.stringify(b)).toContain('<img src=x onerror=1>');
  });
  it('what is not a closed, one-line page link stays as typed', () => {
    expect(words('[[open and never closed')).toBe('[[open and never closed');
    expect(words('[[]] and [[ ]]')).toBe('[[]] and [[ ]]');
    expect(words('[[a [b]] c')).toBe('[[a [b]] c');
  });
  it('an empty words part falls back to the title', () => expect(words('[[Title|]]')).toBe('Title'));
  it('words that are only direction marks are no words: the link shows the title', () => {
    const m = new Map([['Refund policy|\u202E\u202C', `/page/${A}`], ['|\u202E', `/page/${B}`]]);
    expect(words('See [[Refund policy|\u202E\u202C]].', m)).toBe('See Refund policy.');
    expect(links(parse('See [[Refund policy|\u202E\u202C]].', m))).toEqual([`/page/${A}`]);
    // no title and no words that can be read: not a link, and no link with nothing to say
    expect(links(parse('x [[|\u202E]] y', m))).toEqual([]);
  });
  it('a real https link beside one still works', () => {
    expect(links(parse('[[Refund letters]] and [b](https://example.test/b)'))).toEqual([`/page/${A}`, 'https://example.test/b']);
  });
  it('costs time in proportion to the length, however many openers there are', () => {
    const stats = { ops: 0, links: map };
    const src = '[['.repeat(50_000);
    parseRich(src, stats);
    expect(stats.ops).toBeLessThan(src.length * 12);
  });
});
