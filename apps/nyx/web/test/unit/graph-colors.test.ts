// The graph's colours are the theme's: read from the tokens when it is drawn, and again when the theme changes. No raw colour lives in the graph's code (test/unit/tokens.test.ts
// checks every file of src); here: which token is which, a missing token is the page's own text colour, and each disc stands out from the ground in both looks.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GRAPH_TOKENS, readColors } from '#lib/graph/colors.ts';

const css = readFileSync('src/lib/tokens.css', 'utf8');
const block = (open: RegExp): Record<string, string> => {
  const m = open.exec(css);
  if (!m) throw new Error('no block');
  const body = css.slice(m.index + m[0].length, css.indexOf('\n}', m.index));
  return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((x) => [x[1]!, x[2]!.replace(/\/\*.*?\*\//g, '').trim()]));
};
const DARK = block(/^:root \{/m);
const LIGHT = block(/^:root\[data-theme='light'\] \{/m);

describe('the tokens the graph reads', () => {
  it('are Mine --me-fg, My team --accent, Company --org-fg, the ground --bg, the ink and ring --text, links --edge, lit links --accent', () => {
    expect(GRAPH_TOKENS).toEqual({ mine: '--me-fg', team: '--accent', company: '--org-fg', ground: '--bg', ink: '--text', ring: '--text', link: '--edge', lit: '--accent' });
  });
  it('are all in tokens.css, in the dark look and in the light look', () => {
    for (const name of new Set(Object.values(GRAPH_TOKENS))) {
      expect(DARK[name], `dark ${name}`).toBeTruthy();
      expect(LIGHT[name], `light ${name}`).toBeTruthy();
    }
  });
});

describe('reading the colours', () => {
  const sheet = (look: Record<string, string>) => (name: string) => look[name] ?? '';
  it('are the token values, as written', () => {
    const c = readColors(sheet(DARK), 'rgb(1, 2, 3)');
    expect([c.mine, c.team, c.company, c.ground, c.ink, c.ring, c.link, c.lit]).toEqual([DARK['--me-fg'], DARK['--accent'], DARK['--org-fg'], DARK['--bg'], DARK['--text'], DARK['--text'], DARK['--edge'], DARK['--accent']]);
  });
  it('change with the look: reading again after the theme switches gives the other look\'s colours', () => {
    const dark = readColors(sheet(DARK), 'x');
    const light = readColors(sheet(LIGHT), 'x');
    expect(light.mine).not.toBe(dark.mine);
    expect(light.ground).not.toBe(dark.ground);
    expect(light.mine).toBe(LIGHT['--me-fg']);
  });
  it('take the page\'s own text colour for a token that is missing, so the graph still draws', () => {
    const c = readColors(() => '  ', 'rgb(9, 9, 9)');
    expect(new Set(Object.values(c))).toEqual(new Set(['rgb(9, 9, 9)']));
  });
  it('trim what the sheet gives', () => {
    expect(readColors(() => '  #abcdef \n', 'x').mine).toBe('#abcdef');
  });
});

/** WCAG relative luminance, for a #rrggbb colour. */
const lum = (hex: string): number => {
  const v = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * v[0]! + 0.7152 * v[1]! + 0.0722 * v[2]!;
};
const ratio = (a: string, b: string): number => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

describe('discs and the ring stand out from the ground (3:1) in both looks', () => {
  for (const [look, tokens] of [['dark', DARK], ['light', LIGHT]] as const) {
    const c = readColors((n) => tokens[n] ?? '', 'x');
    for (const part of ['mine', 'team', 'company', 'ring', 'ink'] as const) it(`${look}: ${part} on the ground`, () => expect(ratio(c[part], c.ground)).toBeGreaterThanOrEqual(3));
  }
});
