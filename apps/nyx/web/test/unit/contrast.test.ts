import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// WCAG AA on the colors of tokens.css, both looks: 4.5 for text, 3 for the lines and marks a person needs to see.
const css = readFileSync('src/lib/tokens.css', 'utf8');
const block = (re: RegExp): Record<string, string> => Object.fromEntries([...(re.exec(css)?.[1] ?? '').matchAll(/^\s*(--[a-z0-9-]+):\s*([^;]+?);/gm)].map((m) => [m[1]!, m[2]!]));
const LOOKS = {
  dark: block(/\n:root \{\n  color-scheme: dark;([\s\S]*?)\n\}/),
  light: block(/:root\[data-theme='light'\] \{\n  color-scheme: light;([\s\S]*?)\n\}/),
};
type RGB = [number, number, number];
const fixed = block(/\n:root \{\n  \/\* Fixed in both looks \*\/([\s\S]*?)\n\n/);

const parse = (v: string): { rgb: RGB; a: number } => {
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex) return { rgb: [0, 2, 4].map((i) => Number.parseInt(hex[1]!.slice(i, i + 2), 16)) as RGB, a: 1 };
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(v);
  if (!m) throw new Error(`not a color: ${v}`);
  return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], a: Number(m[4]) };
};
const lum = ([r, g, b]: RGB): number => {
  const f = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a: RGB, b: RGB): number => { const x = lum(a); const y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };

for (const [look, tokens] of Object.entries(LOOKS)) {
  const get = (n: string): { rgb: RGB; a: number } => parse(tokens[n] ?? fixed[n] ?? (() => { throw new Error(`no ${n}`); })());
  const solid = (n: string): RGB => get(n).rgb;
  /** A tint laid over a surface. */
  const over = (tint: string, surface: string): RGB => { const t = get(tint); const s = solid(surface); return t.rgb.map((v, i) => Math.round(v * t.a + s[i]! * (1 - t.a))) as RGB; };
  const SURFACES = ['--panel', '--bg', '--panel-2'];

  describe(`contrast, ${look}`, () => {
    const text = (fg: string, bgOf: (s: string) => RGB, min = 4.5) => {
      for (const s of SURFACES) it(`${fg} on ${s}`, () => expect(ratio(solid(fg), bgOf(s))).toBeGreaterThanOrEqual(min));
    };
    text('--text', solid);
    text('--muted', solid);
    text('--accent', solid); // links
    text('--accent-hover', solid);
    text('--review', solid);
    text('--error', solid);
    text('--warn', solid);
    text('--accent', (s) => over('--me-bg', s), 3); // the accent on a tint is a mark, not words: 3
    text('--me-fg', (s) => over('--me-bg', s));
    text('--org-fg', (s) => over('--org-bg', s));
    text('--error', (s) => over('--error-tint', s));
    text('--warn', (s) => over('--warn-tint', s));
    it('the main button: accent-ink on accent, and on its hover', () => {
      expect(ratio(solid('--accent-ink'), solid('--accent'))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(solid('--accent-ink'), solid('--accent-hover'))).toBeGreaterThanOrEqual(4.5);
    });
    it('the pending pill: white on its purple', () => expect(ratio(solid('--on-pending'), solid('--pending'))).toBeGreaterThanOrEqual(4.5));
    it('the night band: its text and its soft text', () => {
      expect(ratio(solid('--on-night'), solid('--night'))).toBeGreaterThanOrEqual(4.5);
      expect(ratio(solid('--night-soft'), solid('--night'))).toBeGreaterThanOrEqual(4.5);
    });
    it('field and button borders (edge) are 3:1 on panel and bg', () => {
      for (const s of ['--panel', '--bg']) expect(ratio(solid('--edge'), solid(s))).toBeGreaterThanOrEqual(3);
    });
    it('the logo crescent on its tile is 3:1', () => expect(ratio(solid('--logo-moon'), solid('--logo-tile'))).toBeGreaterThanOrEqual(3));
  });
}
