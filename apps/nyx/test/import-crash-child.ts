// Run as a separate process by import-crash.test.ts: a real server gets folder uploads whose current part is one that is not written (or is), and the client
// then hangs up, stalls, or crosses the size limit. Says after each whether the server still answers. A crash of the server process ends the output.
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, startApi } from './api-helpers.ts';
import { createTestDb, seedWorld } from './helpers.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const db = await createTestDb(); await seedWorld(db);
const a = await startApi(db, { imports: { dir: mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'rvc-')), limits: { idleMs: 150, maxBytes: 20_000 } } });
const c = await new Client(a).signIn('ana');
const cases = [['abort', 'pic.png', 'files'], ['abort', 'a.bin', 'other'], ['abort', 'Good.md', 'files'], ['stall', 'pic.png', 'files'], ['more', 'pic.png', 'files'], ['more', 'a.bin', 'other']];
for (const [mode, fname, part] of cases) {
  const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${c.cookie}\r\norigin: ${a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: 15000\r\n\r\n`;
  const first = `--ZZ\r\ncontent-disposition: form-data; name="${part}"; filename="${fname}"\r\n\r\n` + 'x'.repeat(3000);
  const s = net.connect(Number(new URL(a.base).port), '127.0.0.1');
  s.on('error', () => {});
  const more = mode === 'more'; // no length said, so the limit is met while a part streams
  s.write(more ? head.replace('content-length: 15000', 'transfer-encoding: chunked') + chunk(first) : head + first);
  await wait(60);
  if (mode === 'abort') s.destroy();
  if (more) s.write(chunk('y'.repeat(45_000)));
  await wait(mode === 'stall' ? 300 : 120);
  const h = await fetch(`${a.base}/healthz`).then((r) => r.status);
  if (h !== 200) throw new Error(`${mode} ${fname}: the server answers ${h}`);
  s.destroy();
}
function chunk(t: string) { return `${Buffer.byteLength(t).toString(16)}\r\n${t}\r\n`; }
console.log('all answered');
await a.close(); await db.drop(); process.exit(0);
