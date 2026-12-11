// Run as a separate process by import-crash.test.ts: a real server gets a folder upload whose current part is one that is not written (or is), and the client
// then hangs up, stalls, or crosses the size limit. Prints whether the server still answers. A crash of the server process shows as exit code 1.
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { Client, startApi } from './api-helpers.ts';
import { createTestDb, seedWorld } from './helpers.ts';

const mode = process.argv[2] ?? 'abort'; // abort | stall | more
const fname = process.argv[3] ?? 'pic.png';
const part = process.argv[4] ?? 'files';
const db = await createTestDb(); await seedWorld(db);
process.on('exit', (c) => { console.log('SERVER PROCESS EXIT', c); });
const a = await startApi(db, { imports: { dir: mkdtempSync(join(process.env.TMPDIR!, 'rvc-')), limits: { idleMs: 500, ...(mode === 'more' ? { maxBytes: 20_000 } : {}) } } });
const c = await new Client(a).signIn('ana');
const port = Number(new URL(a.base).port);
const head = `POST /api/imports HTTP/1.1\r\nhost: x\r\ncookie: ${c.cookie}\r\norigin: ${a.origin}\r\ncontent-type: multipart/form-data; boundary=ZZ\r\ncontent-length: 100000\r\n\r\n`;
const first = `--ZZ\r\ncontent-disposition: form-data; name="${part}"; filename="${fname}"\r\n\r\n` + 'x'.repeat(3000);
await new Promise<void>((resolve) => {
  const s = net.connect(port, '127.0.0.1', () => { s.write(head + first); setTimeout(() => { if (mode === 'abort') s.destroy(); if (mode === 'more') s.write('y'.repeat(45000)); resolve(); }, 300); });
  s.on('error', () => {});
});
await new Promise((r) => setTimeout(r, 1500));
const h = await fetch(`${a.base}/healthz`).then((r) => r.status).catch((e) => 'down: ' + e.message);
console.log('server answers:', h);
await a.close(); await db.drop(); process.exit(0);
