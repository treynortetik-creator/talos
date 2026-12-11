// The 3D libraries are their own bundle (vite.graph.config.ts), never part of the app's: with the app's one-code-file setting, a dynamic import would fold them into every screen.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { build } from 'vite';

describe('how the graph is built', () => {
  it('builds the graph bundle before the app, and the end-to-end build keeps the test hooks', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string>; devDependencies: Record<string, string> };
    expect(pkg.scripts.build).toBe('svelte-kit sync && vite build -c vite.graph.config.ts && vite build');
    expect(pkg.scripts['test:e2e']).toContain('NYX_TEST_HOOKS=1');
    expect(pkg.scripts['test:real']).not.toContain('NYX_TEST_HOOKS');
  });
  it('pins the two libraries to exact versions', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies['3d-force-graph']).toBe('1.80.0');
    expect(pkg.devDependencies.three).toBe('0.184.0');
  });
  it('names its bundle in the app only through the build\'s address, and loads it by that address', () => {
    const load = readFileSync('src/lib/graph/load.ts', 'utf8');
    expect(load).toContain('import(/* @vite-ignore */ __NYX_GRAPH_URL__)');
    // no screen of the app imports the scene, the library or three: only the lazy loader names the source, and only in development
    const importers = ['src/routes', 'src/lib/ui', 'src/lib/server'].flatMap((d) => grep(d, /from ['"](?:3d-force-graph|three)['"]|graph\/scene\.ts|graph\/entry\.ts/));
    expect(importers).toEqual([]);
  });
  it('leaves the test hooks out of an ordinary build', async () => {
    const out = (await build({ configFile: 'vite.graph.config.ts', logLevel: 'silent', build: { write: false } })) as { output: { type: string; code?: string }[] }[] | { output: { type: string; code?: string }[] };
    const chunks = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output).filter((c) => c.type === 'chunk');
    expect(chunks).toHaveLength(1);
    const code = chunks[0]!.code!;
    expect(code).toContain('webglcontextlost');
    expect(code).not.toContain('__exploreGraph');
  }, 60_000);
});

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
function grep(dir: string, re: RegExp): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return grep(p, re);
    return /\.(ts|svelte)$/.test(p) && re.test(readFileSync(p, 'utf8')) ? [p] : [];
  });
}
