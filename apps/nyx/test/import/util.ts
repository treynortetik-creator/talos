import { readFileSync, readdirSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { renderLinks } from '../fixture-links.ts';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { newCounts, type Counts } from '../../src/import/common.ts';

const made: string[] = [];

/** A temp wiki on disk from {relative path: text | bytes}. Returns its real path. */
export function makeWiki(files: Record<string, string | Uint8Array> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nyx-imp-')));
  made.push(root);
  for (const [rel, data] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
  }
  return root;
}

export function makeStudioWiki(): string {
  const templates = fileURLToPath(new URL('../fixtures/wiki/', import.meta.url));
  const files: Record<string, string> = {};
  for (const path of readdirSync(templates, { recursive: true, withFileTypes: true })) {
    if (!path.isFile()) continue;
    const filename = join(path.parentPath, path.name);
    files[relative(templates, filename)] = renderLinks(readFileSync(filename, 'utf8'));
  }
  return makeWiki(files);
}

export function cleanupWikis(): void {
  for (const r of made.splice(0)) rmSync(r, { recursive: true, force: true });
}

export const counts = (): Counts => newCounts();
export const NOW = Date.parse('2031-06-01T12:00:00Z');
