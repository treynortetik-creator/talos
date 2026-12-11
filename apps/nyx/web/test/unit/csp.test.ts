import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// SvelteKit's screen-reader announcer carries a style attribute. The content security policy allows that one text by its hash and nothing else.
// If Kit changes the text (a new version), this fails, and the hash in vite.config.ts has to be made again from the new text.
describe("the style attribute allowed by hash", () => {
  const kit = readFileSync('node_modules/@sveltejs/kit/src/runtime/components/root.svelte', 'utf8');
  const config = readFileSync('vite.config.ts', 'utf8');
  const styles = [...kit.matchAll(/style="([^"]*)"/g)].map((m) => m[1] ?? '');

  it('is the announcer, and is the only inline style attribute Kit writes', () => {
    expect(styles).toHaveLength(1);
    expect(styles[0]).toContain('clip-path: inset(50%)');
  });

  it("is allowed by its exact hash: Kit's text and the hash in the config agree (a new Kit version may change the text; if this fails, make the hash again)", () => {
    const hash = createHash('sha256').update(styles[0] ?? '').digest('base64');
    expect(config).toContain(`'sha256-${hash}'`);
    expect(config).toContain("'unsafe-hashes'");
    expect(config).not.toMatch(/'style-src-attr': \[[^\]]*unsafe-inline/);
  });
});

// The graph's libraries (their own bundle, loaded only on the graph screen) each put one <style> of CSS in the page when they load: made empty, then given its text.
// The policy allows those exact texts by hash (and the empty text) and nothing else. A new version of a library that changes its CSS fails here, and the hash in vite.config.ts is made again.
describe('the styles of the graph libraries allowed by hash', () => {
  const config = readFileSync('vite.config.ts', 'utf8');
  const sha = (text: string): string => `sha256-${createHash('sha256').update(text).digest('base64')}`;
  const cssOf = (file: string): string[] => [...readFileSync(file, 'utf8').matchAll(/var css_248z\s*=\s*("(?:[^"\\]|\\.)*")/g)].map((m) => JSON.parse(m[1] ?? '""') as string);
  const LIBS = ['node_modules/float-tooltip/dist/float-tooltip.mjs', 'node_modules/three-render-objects/dist/three-render-objects.mjs', 'node_modules/3d-force-graph/dist/3d-force-graph.mjs'];
  const elem = /'style-src-elem': \[([^\]]*)\]/.exec(config)?.[1] ?? '';

  it('is one text of CSS from each of the three libraries that add one', () => {
    for (const f of LIBS) expect(cssOf(f), f).toHaveLength(1);
    // the other libraries of the bundle add none
    expect(cssOf('node_modules/three-forcegraph/dist/three-forcegraph.mjs')).toEqual([]);
  });
  it("allows each library's CSS by its exact hash, and the empty text, and no other, in style-src-elem (and keeps 'self' for the linked files)", () => {
    const hashes = [...LIBS.flatMap(cssOf).map(sha), sha('')];
    expect(sha('')).toBe('sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=');
    for (const h of hashes) expect(elem, h).toContain(`'${h}'`);
    expect([...elem.matchAll(/'(sha256-[^']+)'/g)].map((m) => m[1]).sort()).toEqual([...hashes].sort());
    expect(elem).toContain("'self'");
    expect(elem).not.toMatch(/unsafe-inline/);
  });
  it('leaves style attributes to the announcer\'s hash alone', () => {
    const attr = /'style-src-attr': \[([^\]]*)\]/.exec(config)?.[1] ?? '';
    expect([...attr.matchAll(/'(sha256-[^']+)'/g)]).toHaveLength(1);
    expect(attr).not.toMatch(/unsafe-inline/);
  });
});
