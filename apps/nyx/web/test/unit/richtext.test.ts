import { describe, expect, it } from 'vitest';
import { httpsOnly, parseRich, type Block, type Inline } from '#lib/richtext.ts'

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
