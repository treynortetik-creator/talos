import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';
import { parsePublicUrl } from './src/lib/server/config.ts';

// The web app's address is part of the build: NYX_PUBLIC_URL, checked here, becomes Kit's `paths.origin`. The node adapter then uses it as the base of
// every request URL (it reads nothing of Host or X-Forwarded-*, and no ORIGIN setting at run time), and Kit's own form check (CSRF) compares the Origin header to it.
// The same value is baked in for the server (`__NYX_BUILT_ORIGIN__`), which refuses to start under another NYX_PUBLIC_URL. A build without it fails.
// The dev server and the unit tests build nothing: they use it when it is there.

/**
 * The address of the graph's own bundle (vite.graph.config.ts builds it first: `npm run build` does both). A hash of the file is part of the address, so a new build is a new
 * address. Only a build bakes it in; the dev server loads the source, and the unit tests never draw. `vite build` itself with no graph bundle stops here rather than ship a graph
 * that can never be drawn (svelte-kit sync, which `npm run typecheck` runs, reads this file too, as a "build", and has no use for the address: it is left empty there).
 */
function graphUrl(command: string): string {
  if (command !== 'build') return '';
  const file = 'static/graph/graph.js';
  if (!existsSync(file)) {
    if (process.argv.slice(2).includes('build')) throw new Error('The graph bundle is not built: run `npm run build`, which builds it (vite.graph.config.ts) before the app');
    return '';
  }
  return `/graph/graph.js?v=${createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12)}`;
}

export default defineConfig(({ command }) => {
  const raw = process.env.NYX_PUBLIC_URL;
  const origin = command === 'build' || raw ? parsePublicUrl(raw).origin : '';
  return {
    define: { __NYX_BUILT_ORIGIN__: JSON.stringify(command === 'build' ? origin : ''), __NYX_GRAPH_URL__: JSON.stringify(graphUrl(command)) },
    plugins: [
      sveltekit({
        adapter: adapter(),
        ...(origin ? { paths: { origin } } : {}),
        // One code file, not one per screen: Safari remembers a file that failed to load, so a screen tapped with no network stayed broken after it came back.
        // (It does not cure a first load whose one file fails: Safari then needs a new tab or a few reloads.)
        output: { bundleStrategy: 'single' },
        // Pages hold private notes: nothing loads from anywhere else, and nothing may frame them.
        csp: {
          mode: 'auto',
          directives: {
            'default-src': ['self'],
            'base-uri': ['none'],
            'form-action': ['self'],
            'frame-ancestors': ['none'],
            'object-src': ['none'],
          // SvelteKit's screen-reader announcer has a style attribute (node_modules/@sveltejs/kit/src/runtime/components/root.svelte). Only that
          // exact text is allowed, by its hash. A new Kit version may change the text: test/unit/csp.test.ts then fails and says so.
          // The same for the graph's libraries (src/lib/graph, their own bundle): each adds one <style> of its own CSS when it is loaded (a tooltip, a line of help, a message: none of them is
          // shown here), put in the page empty and then given its text, so the empty text is allowed too. Those exact texts only, by hash: 'self' is kept for the linked files.
          // test/unit/csp.test.ts checks every hash against the pinned libraries' own text, so a new version that changes one fails there and says so.
          'style-src-elem': [
            'self',
            'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
            'sha256-9xjtvxMT1ApHlgn9ohbh2FNfvK5Tqtzy94BjfXBeMSY=',
            'sha256-yfc2FhpkFR0EAy3T+zDsaAFGXSP9B3ELNvaJKDzNhkk=',
            'sha256-0/4q5IwejFb2zgHlQwwtwmGHS8ZbXE1kmz/TkRFlZ7M=',
          ],
          'style-src-attr': ['unsafe-hashes', 'sha256-S8qMpvofolR8Mpjy4kQvEm7m1q8clzU4dfDH0AmvZjo='],
          },
        },
        // No offline copy in this version: no service worker is built and no page registers one (test/unit/no-service-worker.test.ts).
        serviceWorker: { register: false },
      }),
    ],
    test: { include: ['test/unit/**/*.test.ts'] },
  };
});
