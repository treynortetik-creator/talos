import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// This version keeps nothing on the device: no service worker is built, and nothing in the app registers one.
// (The built client is checked as well, in test/e2e/no-service-worker.spec.ts, which runs after a build.)
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

describe('no service worker', () => {
  it('has no service worker source, and the config turns registration off', () => {
    expect(existsSync('src/service-worker')).toBe(false);
    expect(existsSync('src/service-worker.ts')).toBe(false);
    expect(readFileSync('vite.config.ts', 'utf8')).toMatch(/serviceWorker: \{ register: false \}/);
  });
  it('has nothing in the app that registers one, or asks for one', () => {
    for (const f of files('src').filter((n) => /\.(ts|svelte|html)$/.test(n)))
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/serviceWorker|service-worker/);
  });
});
