// A part that is skipped (not a note, hidden, a bad name, an unknown part name) or half written must never be able to crash the server when the
// upload ends badly: the client hangs up, stalls, or crosses the size limit. Each case runs a real server in its own process, so a crash fails here.
import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const child = async (mode: string, fname: string, part = 'files') => {
  try {
    const r = await run('node', [fileURLToPath(new URL('./import-crash-child.ts', import.meta.url)), mode, fname, part], { timeout: 60_000, env: process.env });
    return r.stdout + r.stderr;
  } catch (e) { const x = e as { stdout?: string; stderr?: string }; return `${x.stdout ?? ''}${x.stderr ?? ''}CHILD FAILED`; }
};
const survived = (out: string) => out.includes('server answers: 200') && out.includes('SERVER PROCESS EXIT 0') && !out.includes('CHILD FAILED');

describe('a torn-down upload does not take the server down', () => {
  for (const [what, fname, part] of [['a picture', 'pic.png', 'files'], ['a hidden file', '.hidden.md', 'files'], ['a name that is not safe', '../x.md', 'files'], ['a part nobody asked for', 'a.bin', 'other'], ['a note being written', 'Good.md', 'files']]) {
    it(`the client hangs up while ${what} is streaming`, async () => { expect(survived(await child('abort', fname, part))).toBe(true); }, 90_000);
  }
  it('the upload stalls into the idle timeout while a picture is streaming', async () => { expect(survived(await child('stall', 'pic.png'))).toBe(true); }, 90_000);
  it('the total size limit is crossed in the middle of a picture', async () => { expect(survived(await child('more', 'pic.png'))).toBe(true); }, 90_000);
  it('the total size limit is crossed in the middle of a part nobody asked for', async () => { expect(survived(await child('more', 'a.bin', 'other'))).toBe(true); }, 90_000);
});
