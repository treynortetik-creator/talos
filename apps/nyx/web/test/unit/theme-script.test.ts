import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The theme is chosen before the first paint by a small inline script in the page's head. It carries Kit's nonce placeholder (the CSP has no 'unsafe-inline').
const html = readFileSync('src/app.html', 'utf8');
const m = /<script nonce="%sveltekit\.nonce%">([\s\S]*?)<\/script>/.exec(html);
const body = m?.[1] ?? '';

const run = (store: () => string | null): string | null => {
  let attr: string | null = null;
  const document = { documentElement: { setAttribute: (k: string, v: string) => { if (k === 'data-theme') attr = v; } } };
  runInNewContext(body, { document, localStorage: { getItem: store } });
  return attr;
};

describe('the inline theme script', () => {
  it('is there, with the nonce placeholder, before everything Kit puts in the head', () => {
    expect(m).not.toBeNull();
    expect(html.indexOf('%sveltekit.nonce%')).toBeLessThan(html.indexOf('%sveltekit.head%'));
    expect(html.match(/<script/g)).toHaveLength(1);
  });
  it('has no colour in it', () => expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(/i));
  it('reads the key nyx-theme', () => expect(body).toContain("'nyx-theme'"));
  it('sets light when light is stored', () => expect(run(() => 'light')).toBe('light'));
  it('sets dark when dark is stored', () => expect(run(() => 'dark')).toBe('dark'));
  it('sets dark for nothing, for another value, and when storage throws', () => {
    expect(run(() => null)).toBe('dark');
    expect(run(() => 'sepia')).toBe('dark');
    expect(run(() => { throw new Error('blocked'); })).toBe('dark');
  });
  it('and the page says it takes both schemes', () => expect(html).toContain('<meta name="color-scheme" content="dark light" />'));
});
