// Builds the zip for the import walkthrough: the files of test/fixtures/import-e2e/ (the README there says what each is for). Usage: node scripts/import-e2e-zip.ts out.zip   (or import `importE2eEntries` / `importE2eZip`).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderLinks } from '../test/fixture-links.ts';
import { makeZip, type ZEntry } from '../test/zipmaker.ts';

export const FIXTURE_DIR = fileURLToPath(new URL('../test/fixtures/import-e2e', import.meta.url));
const walk = (d: string, rel = ''): string[] => readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
  .flatMap((e) => (e.isDirectory() ? walk(join(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]));

export function importE2eEntries(dir = FIXTURE_DIR): ZEntry[] {
  const entries = walk(dir).filter((p) => p !== 'README.md').map((name) => {
    const bytes = readFileSync(join(dir, name));
    const data = dir === FIXTURE_DIR && name.endsWith('.md') ? Buffer.from(renderLinks(bytes.toString())) : bytes;
    return { name, data };
  });
  if (dir === FIXTURE_DIR) entries.unshift({ name: '.obsidian/app.json', data: Buffer.from('{}') });
  return entries;
}
export const importE2eZip = (dir = FIXTURE_DIR): Buffer => makeZip(importE2eEntries(dir));

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = process.argv[2];
  if (!out) { console.error('usage: node scripts/import-e2e-zip.ts out.zip'); process.exit(2); }
  writeFileSync(out, importE2eZip());
  console.log(`wrote ${out}`);
}
