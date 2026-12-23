import { describe, expect, it } from 'vitest';
import { MAX_CHARS, httpsOnly, parseRich, type Block, type Inline } from '#lib/richtext.ts';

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

  it('never cuts a page silently: past the limit the text ends with a visible line', () => {
    const b = parseRich('word '.repeat(MAX_CHARS / 5 - 10));
    expect(b.at(-1)?.t).not.toBe('cut');
    const long = parseRich('a'.repeat(MAX_CHARS + 10));
    expect(long.at(-1)).toEqual({ t: 'cut' });
    expect(long).toHaveLength(2);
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
  it('a link whose raw text is in the server\'s list becomes a link to its page: the title, or the words after |', () => {
    const b = parse('See [[Refund letters]] and [[Refund policy|the company policy]].');
    expect(links(b)).toEqual([`/page/${A}`, `/page/${B}`]);
    expect(words('See [[Refund letters]] and [[Refund policy|the company policy]].')).toBe('See Refund letters and the company policy.');
    const p = b[0] as Extract<Block, { t: 'p' }>;
    expect(p.c.filter((n) => n.t === 'link').every((n) => n.t === 'link' && n.page === true)).toBe(true);
  });
  it('the raw text must match exactly: the titles are never looked up by any other means', () => {
    expect(links(parse('[[ Refund letters ]]'))).toEqual([]);
    expect(links(parse('[[Refund policy|other words]]'))).toEqual([]);
  });
  it('a hostile title or words stay text', () => {
    const m = new Map([['<img src=x onerror=1>', `/page/${A}`]]);
    const b = parse('[[<img src=x onerror=1>]]', m);
    expect(links(b)).toEqual([`/page/${A}`]);
    expect(JSON.stringify(b)).toContain('<img src=x onerror=1>');
  });
});
