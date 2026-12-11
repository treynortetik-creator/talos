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

describe('sending', () => {
  it('posts to the web app\'s own path and asks for JSON; the body is the form', () => {
    const { x } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    expect([x.method, x.url]).toEqual(['POST', '/import/upload']);
    expect(x.headers.accept).toBe('application/json');
    expect(x.sent).toBeInstanceOf(FormData);
  });
  it('progress comes from the upload, the end of the sending says so once, and the 201 ends it with the id', async () => {
    const { x, up, events } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    x.progress(10, 100);
    x.progress(60, 100);
    x.finish(201, { id: ID });
    expect(await up.done).toEqual({ ok: true, id: ID });
    expect(events.filter((e) => e.startsWith('p '))).toEqual(['p 10/100', 'p 60/100']);
    expect(events.filter((e) => e.startsWith('step '))).toEqual(['step 50']); // a jump says the newest step, once
    expect(events.at(-1)).toBe('sent');
  });
  it('speaks at 25% steps only, once each', () => {
    const { x, events } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    for (let i = 1; i <= 100; i += 1) x.progress(i, 100);
    expect(events.filter((e) => e.startsWith('step '))).toEqual(['step 25', 'step 50', 'step 75', 'step 100']);
  });
  it('a progress that cannot be computed is not a number to show', () => {
    const { x, events } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    x.progress(5, 0, false);
    expect(events).toEqual([]);
  });
});

describe('each way it ends', () => {
  const ends = async (status: number, body: unknown) => {
    const { x, up } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    x.finish(status, body);
    return up.done;
  };
  it('an error is our line for the core\'s status and code', async () => {
    expect(await ends(413, { error: 'too_large' })).toEqual({ ok: false, code: 'too_large' });
    expect(await ends(413, { error: 'too_many_files' })).toEqual({ ok: false, code: 'too_many_files' });
    expect(await ends(422, { error: 'zip_bomb' })).toEqual({ ok: false, code: 'zip_bomb' });
    expect(await ends(422, { error: 'bad_zip' })).toEqual({ ok: false, code: 'bad_zip' });
    expect(await ends(422, { error: 'unreadable_upload' })).toEqual({ ok: false, code: 'unreadable_upload' });
    expect(await ends(408, { error: 'upload_stalled' })).toEqual({ ok: false, code: 'upload_stalled' });
    expect(await ends(429, { error: 'too_many_imports' })).toEqual({ ok: false, code: 'too_many_imports' });
    expect(await ends(429, { error: 'too_much_staged' })).toEqual({ ok: false, code: 'too_much_staged' });
    expect(await ends(503, { error: 'busy' })).toEqual({ ok: false, code: 'busy' });
    expect(await ends(403, { error: 'not_yours' })).toEqual({ ok: false, code: 'not_yours' });
    expect(await ends(415, { error: 'unsupported_media_type' })).toEqual({ ok: false, code: 'unsupported' });
    expect(await ends(500, { error: 'server_error' })).toEqual({ ok: false, code: 'other' });
  });
  it('an answer that is not JSON, or a 201 with no id, is "other", not a redirect to nowhere', async () => {
    expect(await ends(502, '<html>bad gateway</html>')).toEqual({ ok: false, code: 'other' });
    expect(await ends(201, {})).toEqual({ ok: false, code: 'other' });
    expect(await ends(201, { id: '../x' })).toEqual({ ok: false, code: 'other' });
  });
  it('signed out (401) is its own end: the screen leaves for sign-in', async () => {
    expect(await ends(401, { error: 'unauthenticated' })).toEqual({ ok: false, code: 'signed_out' });
  });
  it('the connection dropping is the network line', async () => {
    const { x, up } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    x.onerror?.();
    expect(await up.done).toEqual({ ok: false, code: 'network' });
  });
  it('a timeout is the network line too', async () => {
    const { x, up } = run({ place: 'mine', zip: file('a.zip'), files: [] });
    x.ontimeout?.();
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
