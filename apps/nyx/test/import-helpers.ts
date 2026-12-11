import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api, Client, Res } from './api-helpers.ts';
import { makeZip, multipart, type ZEntry } from './zipmaker.ts';

export const tmpDirs: string[] = [];
export const scratch = (): string => { const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'nyx-imp-')); tmpDirs.push(d); return d; };
export const cleanScratch = () => { for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true }); };

/** A small pottery-studio set of notes (invented), with the kinds of file an upload really has. */
export const SAMPLE: Record<string, string> = {
  'Home.md': '# Studio home\n\nSee [[Kiln notes]] and [[Not written yet]].\n',
  'Projects/Atlas/Plan.md': '---\ntitle: Atlas plan\naliases: [Atlas]\n---\nThe plan. Back to [[Studio home]].\n',
  'Projects/Atlas/Budget.txt': 'Budget for the autumn show, see [[Atlas plan]].\n',
  'Kiln notes.markdown': 'Cone 6 firing takes about ten hours.\n',
  'Glaze/Celadon.md': 'Celadon needs a reduction firing. [[Home]]\n',
};

export const zipOf = (files: Record<string, string | Buffer>, extra: ZEntry[] = []): Buffer =>
  makeZip([...Object.entries(files).map(([name, data]) => ({ name, data })), ...extra]);

/** POST a multipart body as a signed-in client. Returns the parsed answer. */
export async function postMultipart(c: Client, api: Api, path: string, parts: { name: string; filename?: string; data: Buffer | string }[], o: { origin?: string | null; noCookie?: boolean } = {}): Promise<Res> {
  const { body, type } = multipart(parts);
  const headers: Record<string, string> = { 'content-type': type };
  if (c.cookie && !o.noCookie) headers.cookie = c.cookie;
  const origin = o.origin === undefined ? api.origin : o.origin;
  if (origin !== null) headers.origin = origin;
  const r = await fetch(`${api.base}${path}`, { method: 'POST', headers, body: new Uint8Array(body) });
  const text = await r.text();
  let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: r.status, headers: r.headers, json, text };
}
export const uploadZip = (c: Client, api: Api, zip: Buffer, place?: string) =>
  postMultipart(c, api, '/api/imports', [...(place ? [{ name: 'place', data: place }] : []), { name: 'zip', filename: 'notes.zip', data: zip }]);
export const uploadFiles = (c: Client, api: Api, files: Record<string, string | Buffer>, place?: string) =>
  postMultipart(c, api, '/api/imports', [...(place ? [{ name: 'place', data: place }] : []), ...Object.entries(files).map(([filename, data]) => ({ name: 'files', filename, data }))]);

import net from 'node:net';
/** A raw HTTP exchange over a socket: send chunks with pauses, read whatever comes back until the server closes (or `wait` ms pass). */
export function rawExchange(port: number, chunks: { data: Buffer | string; after?: number }[], wait = 3000): Promise<{ status: number; text: string; closed: boolean }> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = ''; let closed = false;
    s.on('data', (d) => { buf += d.toString('latin1'); });
    s.on('error', () => {});
    s.on('close', () => { closed = true; });
    const finish = () => { const m = /^HTTP\/1\.1 (\d{3})/.exec(buf); s.destroy(); resolve({ status: m ? +m[1] : 0, text: buf, closed }); };
    const t = setTimeout(finish, wait);
    s.on('close', () => { clearTimeout(t); finish(); });
    s.on('connect', async () => { for (const c of chunks) { if (c.after) await new Promise((r) => setTimeout(r, c.after)); if (!s.destroyed) s.write(c.data); } });
  });
}
