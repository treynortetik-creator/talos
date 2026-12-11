import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

// Reading a brief by its id marks it as opened (API.md 14). So no link may preload a page on hover or on touch: the one that opens a brief is
// only ever followed by a tap, and nothing else sets a preload for the whole app either.
describe('nothing in the app preloads a page', () => {
  it('has no data-sveltekit-preload, preloadData( or preloadCode( anywhere in src', () => {
    const bad = files('src').filter((f) => /data-sveltekit-preload|preloadData\(|preloadCode\(/.test(readFileSync(f, 'utf8')));
    expect(bad).toEqual([]);
  });
  it('the brief page asks for the brief by its id only in its own load, which runs only when it is opened', () => {
    const users = files('src').filter((f) => /PATHS\.brief\(/.test(readFileSync(f, 'utf8')));
    expect(users.map((f) => f.replace(/\\/g, '/'))).toEqual(['src/routes/(app)/brief/[date]/+page.server.ts']);
  });
});
