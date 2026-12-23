// The browser side of the upload: one XHR (fetch has no upload progress) to the web app's own POST /import/upload, with a zip part, or the files of a folder each named by
// its relative path, and the place first. Progress, the end of the sending, a stop, and each way it can end.
import { describe, expect, it } from 'vitest';
import { buildForm, startUpload, type XhrLike } from '#lib/import-upload.ts';

class FakeXhr implements XhrLike {
  method = '';
  url = '';
  headers: Record<string, string> = {};
  sent: unknown = null;
  aborted = false;
  status = 0;
  responseText = '';
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null; onload: (() => void) | null } = { onprogress: null, onload: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  open(m: string, u: string) { this.method = m; this.url = u; }
  setRequestHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; }
  send(b: unknown) { this.sent = b; }
  abort() { this.aborted = true; this.onabort?.(); }
  progress(loaded: number, total: number, computable = true) { this.upload.onprogress?.({ lengthComputable: computable, loaded, total }); }
  finish(status: number, body: unknown) { this.upload.onload?.(); this.status = status; this.responseText = typeof body === 'string' ? body : JSON.stringify(body); this.onload?.(); }
}
const file = (name: string, size = 3, rel = '') => {
  const f = new File(['x'.repeat(size)], name);
  if (rel) Object.defineProperty(f, 'webkitRelativePath', { value: rel });
  return f;
};
const run = (input: Parameters<typeof startUpload>[0]) => {
  const x = new FakeXhr();
  const events: string[] = [];
  const up = startUpload(input, { onProgress: (l, t) => events.push(`p ${l}/${t}`), onSent: () => events.push('sent'), onStep: (p) => events.push(`step ${p}`) }, () => x);
  return { x, up, events };
};
const ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';

describe('the form', () => {
  it('a zip is one `zip` part, after the place', () => {
    const fd = buildForm({ place: 'mine', zip: file('notes.zip'), files: [] });
    expect([...fd.keys()]).toEqual(['place', 'zip']);
    expect(fd.get('place')).toBe('mine');
    expect((fd.get('zip') as File).name).toBe('notes.zip');
  });
  it('a folder is many `files` parts, each named by its relative path', () => {
    const fd = buildForm({ place: 'team:7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01', zip: null, files: [file('Home.md', 3, 'Wiki/Home.md'), file('Plan.md', 3, 'Wiki/Projects/Plan.md'), file('loose.md')] });
    expect([...fd.keys()]).toEqual(['place', 'files', 'files', 'files']);
    expect(fd.getAll('files').map((f) => (f as File).name)).toEqual(['Wiki/Home.md', 'Wiki/Projects/Plan.md', 'loose.md']);
  });
});

describe('each way it ends', () => {
  it('the connection dropping is the network line', async () => {
    const { x, up } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    x.onerror?.();
    expect(await up.done).toEqual({ ok: false, code: 'network' });
  });
  it('[Stop] aborts the request and says it was stopped; the end is told once', async () => {
    const { x, up } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    up.stop();
    expect(x.aborted).toBe(true);
    expect(await up.done).toEqual({ ok: false, code: 'stopped' });
    x.finish(201, { id: ID }); // a late answer changes nothing
    expect(await up.done).toEqual({ ok: false, code: 'stopped' });
  });
});
