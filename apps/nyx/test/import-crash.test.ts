// A part that is skipped (not a note, an unknown part name) or half written must never be able to crash the server when the upload ends badly: the
// client hangs up, stalls, or crosses the size limit. A real server in its own process gets one bad upload after another, so a crash fails here.
import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

it('uploads that hang up, stall or cross the size limit do not take the server down', async () => {
  const child = fileURLToPath(new URL('./import-crash-child.ts', import.meta.url));
  const out = await promisify(execFile)('node', [child], { timeout: 60_000, env: process.env }).then((r) => r.stdout, (e) => `${e.stdout}${e.stderr}`);
  expect(out).toContain('all answered');
}, 90_000);
