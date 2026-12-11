// What the import specs share: a zip that is only bytes (the mock core does not unpack it), the folder of notes on disk, and the way to a check screen.
import AxeBuilder from '@axe-core/playwright';
import { mkdtempSync, mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Page, request } from '@playwright/test';
import { CORE } from '../../playwright.config.ts';
import { expect, importLog, setState } from './helpers.ts';

export const MB = 1024 * 1024;
/** A zip as far as the mock core cares: the bytes of `mb` megabytes after the signature. */
export const zip = (mb = 0, name = 'notes.zip') => ({ name, mimeType: 'application/zip', buffer: Buffer.concat([Buffer.from('PK\u0003\u0004'), Buffer.alloc(Math.round(mb * MB))]) });

/** A folder of notes on disk: `Wiki/Home.md`, `Wiki/Projects/Plan.md`, `Wiki/Glaze/Celadon.md` (the picked folder's own name is the first part of each path). */
export function folderOfNotes(extra = 0): string {
  const root = join(mkdtempSync(join(tmpdir(), 'nyx-import-e2e-')), 'Wiki');
  mkdirSync(join(root, 'Projects'), { recursive: true });
  mkdirSync(join(root, 'Glaze'), { recursive: true });
  writeFileSync(join(root, 'Home.md'), '# Home\nhello\n');
  writeFileSync(join(root, 'Projects', 'Plan.md'), '# Plan\n[[Home]]\n');
  writeFileSync(join(root, 'Glaze', 'Celadon.md'), '# Celadon\n');
  for (let i = 0; i < extra; i += 1) writeFileSync(join(root, `n${i}.md`), 'x');
  return root;
}
/** A folder with one file the size of `bytes` (a sparse file: nothing is written). */
export function folderWithBig(bytes: number): string {
  const root = join(mkdtempSync(join(tmpdir(), 'nyx-import-e2e-')), 'Big');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'big.md'), '');
  truncateSync(join(root, 'big.md'), bytes);
  return root;
}

/** A zip file on disk of `mb` megabytes (a sparse file: nothing is written but the signature): for sends too big to hand over as a buffer. */
export function zipOnDisk(mb: number, name = 'notes.zip'): string {
  const dir = mkdtempSync(join(tmpdir(), 'nyx-import-e2e-'));
  const path = join(dir, name);
  writeFileSync(path, Buffer.from('PK\u0003\u0004'));
  truncateSync(path, Math.round(mb * MB));
  return path;
}

export const zipInput = (page: Page) => page.locator('input[type="file"][name="zip"]');
export const folderInput = (page: Page) => page.locator('input[type="file"][name="files"]');
export const send = (page: Page) => page.getByRole('button', { name: 'Send for checking' });

/** The core in a state (the import flags), the Choose screen open. */
export async function openChoose(page: Page, imports = '', extra: Parameters<typeof setState>[0] = {}): Promise<void> {
  await setState({ imports, ...extra });
  await page.goto('/import');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Import notes');
  await page.waitForLoadState('networkidle'); // a press before this would be a plain form post
}
/** Chooses a zip and sends it: the check screen of the import the core made. Returns the import's id. */
export async function toCheck(page: Page, imports = '', size = 0): Promise<string> {
  await openChoose(page, imports);
  await zipInput(page).setInputFiles(zip(size));
  await send(page).click();
  await expect(page).toHaveURL(/\/import\/[0-9a-f-]{36}$/);
  return page.url().split('/').pop()!;
}
export async function setRunState(id: string, state: string): Promise<void> {
  const api = await request.newContext();
  await api.post(`http://127.0.0.1:${CORE}/__import-state?id=${id}&state=${state}`);
  await api.dispose();
}
export const lastRunId = async (): Promise<string> => (await importLog()).runs.at(-1)!.id;

export const axe = async (page: Page): Promise<string[]> => (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target)}`);
export const lookIs = (page: Page, look: 'dark' | 'light'): Promise<void> => page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), look);
