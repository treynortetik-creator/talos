import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
const src = files('src').filter((f) => /\.(css|svelte|ts|html)$/.test(f) && !f.endsWith('src/lib/tokens.css'));

describe('tokens are the only place for raw values', () => {
  it('has no raw color outside tokens.css', () => {
    const bad = src.flatMap((f) => {
      const t = readFileSync(f, 'utf8');
      return [...t.matchAll(/#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\(/g)]
        .filter((m) => !/^#[0-9a-fA-F]+$/.test(m[0]) || !/&#|href=["']#|['"`]#[a-z-]+/.test(t.slice(Math.max(0, (m.index ?? 0) - 3), (m.index ?? 0) + 1)))
        .map((m) => `${f}: ${m[0]}`);
    });
    expect(bad).toEqual([]);
  });

  it('has no font size that is not a token', () => {
    const bad = src.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((l) => /font-size\s*:/.test(l) && !/font-size\s*:\s*var\(--t-[a-z-]+\)/.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(bad).toEqual([]);
  });

  it('has no pixel measure outside tokens.css (media queries excepted): spacing, sizes and widths are tokens too', () => {
    const bad = src.flatMap((f) =>
      readFileSync(f, 'utf8')
        .split('\n')
        .filter((l) => /\d(\.\d+)?px\b/.test(l) && !/@media/.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(bad).toEqual([]);
  });

  it('uses one breakpoint: 700', () => {
    const widths = new Set(
      src.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(/@media[^{]*\((?:min|max)-width:\s*([0-9.]+)(px|rem|em)/g)].map((m) => `${m[1]}${m[2]}`)),
    );
    expect([...widths].filter((w) => !/^(700px|699\.98px)$/.test(w))).toEqual([]);
    const tokens = readFileSync('src/lib/tokens.css', 'utf8');
    expect(tokens).toContain('699.98px');
  });

  it('holds every value of the restyle palette: both looks, and the colors fixed in both', () => {
    const t = readFileSync('src/lib/tokens.css', 'utf8').toLowerCase();
    const dark = ['0b1416', '0f1d20', '0c181b', '16282c', 'e7eef0', '7d9398', '00adb4', '04282b', '4fd4da', 'c98bdb', 'd9806f'];
    const light = ['f3f6f6', 'ffffff', 'eef3f3', 'e0e8e8', '11292c', '9a4fb5'];
    const fixed = ['7c3aa6', '004548'];
    for (const hex of [...dark, ...light, ...fixed]) expect(t, hex).toContain(`#${hex}`);
    for (const rgba of ['rgba(0, 173, 180, 0.15)', 'rgba(212, 170, 80, 0.14)', 'rgba(0, 140, 147, 0.12)', 'rgba(176, 130, 40, 0.13)']) expect(t, rgba).toContain(rgba);
    for (const px of ['4px', '8px', '12px', '16px', '24px', '32px', '48px', '960px', '720px', '760px', '232px', '296px', '280px', '44px', '56px', '52px', '40px'])
      expect(t, px).toContain(px);
    expect(t).toContain('color-scheme: dark');
    expect(t).toContain('color-scheme: light');
    expect(t).toContain(":root[data-theme='light']");
    expect(t).not.toContain('prefers-color-scheme'); // dark by default, never the system's choice
  });

  it('has every color in both looks (a look can never miss one)', () => {
    const t = readFileSync('src/lib/tokens.css', 'utf8');
    const names = (block: string): string[] => [...block.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1] ?? '').sort();
    const dark = /\n:root \{\n  color-scheme: dark;([\s\S]*?)\n\}/.exec(t)?.[1] ?? '';
    const light = /:root\[data-theme='light'\] \{\n  color-scheme: light;([\s\S]*?)\n\}/.exec(t)?.[1] ?? '';
    expect(names(dark).length).toBeGreaterThan(20);
    expect(names(light)).toEqual(names(dark));
  });

  it('uses no font file: the faces are the system\'s', () => {
    const t = readFileSync('src/lib/tokens.css', 'utf8');
    expect(t).not.toContain('@font-face');
    expect(readFileSync('package.json', 'utf8')).not.toContain('fontsource');
  });
});
