// POST /import/upload: the browser's folder or zip goes through the web app to the core's POST /api/imports as a STREAM (never read into memory), with the
// session's one cookie and the request's own Origin. What the core answers becomes JSON for the upload screen, or a redirect for a plain form post.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { forwardUpload } from '../../src/lib/server/import-upload.ts';
import { nodePost, type Post } from '../../src/lib/server/import-post.ts';

const ID = '7c2a9d10-4b5e-4f0a-9a31-2d6e8b1c5f01';
const BOUNDARY = '----nyxboundary123';
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const target = (post: Post) => ({ baseUrl: 'http://core.internal:3939', cookie: 'nyx_dev=sess-1', post });
type Posted = { url: string; headers: Record<string, string>; body: ReadableStream<Uint8Array> };
const said = (status: number, body: unknown) => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });

/** A request whose body is a stream that only gives a chunk when it is asked for one, and counts the asks. */
function streamed(chunks: string[], headers: Record<string, string> = { 'content-type': TYPE, origin: 'http://localhost:44942' }) {
  const state = { pulls: 0 };
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ pull(c) { const next = chunks[state.pulls++]; if (next === undefined) c.close(); else c.enqueue(enc.encode(next)); } }, { highWaterMark: 0 });
  const request = new Request('http://localhost:44942/import/upload', { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
  return { request, state, body };
}
const made = { status: 201, body: JSON.stringify({ import: { id: ID } }) };

describe('the body goes on as a stream', () => {
  it('to the core\'s POST /api/imports, with the cookie, the Origin and the boundary, and nothing else', async () => {
    const { request } = streamed(['a', 'b']);
    let seen: Posted | null = null;
    const r = await forwardUpload(request, target(async (url, o) => { seen = { url: String(url), ...o }; return made; }));
    expect(r).toEqual({ ok: true, id: ID });
    expect(seen!.url).toBe('http://core.internal:3939/api/imports');
    expect(seen!.headers['content-type']).toBe(TYPE);
    expect(seen!.headers.cookie).toBe('nyx_dev=sess-1');
    expect(seen!.headers.origin).toBe('http://localhost:44942');
    expect(seen!.headers.accept).toBe('application/json');
    expect(Object.keys(seen!.headers).sort()).toEqual(['accept', 'content-type', 'cookie', 'origin']);
    expect(seen!.body).toBeInstanceOf(ReadableStream); // given on as it is read: never copied, never read here
  });

  it('gives the core the browser\'s chunks as they are, in order', async () => {
    const { request } = streamed(['one', 'two', 'three']);
    let got = '';
    await forwardUpload(request, target(async (_u, o) => {
      const reader = o.body.getReader();
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        got += new TextDecoder().decode(r.value);
      }
      return made;
    }));
    expect(got).toBe('onetwothree');
  });
});

describe('with a real core (node:http): the answer that arrived is the result, whatever happens to the connection after it', () => {
  /** A core that reads `read` bytes, answers, and (as the real one does for an early answer) hangs up on the rest. */
  async function core(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
    const server = http.createServer(handler);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()); }) };
  }
  const big = (mb: number) => {
    const state = { sent: 0 };
    const chunk = new Uint8Array(64 * 1024);
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (state.sent >= mb * 1024 * 1024) return c.close(); state.sent += chunk.length; c.enqueue(chunk); } }, { highWaterMark: 0 });
    return { state, request: new Request('http://localhost:44942/import/upload', { method: 'POST', headers: { 'content-type': TYPE, origin: 'http://localhost:44942' }, body, duplex: 'half' } as RequestInit) };
  };

  it('a core that answers early and hangs up on data still in flight (as it does for a refused upload): its answer, or "unavailable" where a reset takes the answer with it, never a stall; and the browser\'s upload is read to the end', async () => {
    const c = await core((req, res) => {
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: { code: 'too_large', message: 'x' } }));
      res.once('finish', () => req.socket.destroy());
    });
    try {
      const { request, state } = big(24);
      const r = await forwardUpload(request, { baseUrl: c.url, cookie: 'nyx_dev=s', post: nodePost });
      expect(r.ok).toBe(false);
      expect([413, 502]).toContain((r as { status: number }).status); // (some systems drop an answer that a reset follows)
      await vi.waitFor(() => expect(state.sent).toBe(24 * 1024 * 1024));
    } finally {
      await c.close();
    }
  });

  it('a made import is its id; the body arrived whole at the core, with the headers', async () => {
    let got = 0;
    let headers: http.IncomingHttpHeaders = {};
    const c = await core((req, res) => {
      headers = req.headers;
      req.on('data', (d: Buffer) => (got += d.length));
      req.on('end', () => {
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ import: { id: ID } }));
      });
    });
    try {
      const { request } = big(3);
      const r = await forwardUpload(request, { baseUrl: c.url, cookie: 'nyx_dev=s', post: nodePost });
      expect(r).toEqual({ ok: true, id: ID });
      expect(got).toBe(3 * 1024 * 1024);
      expect(headers.cookie).toBe('nyx_dev=s');
      expect(headers.origin).toBe('http://localhost:44942');
      expect(headers['content-type']).toBe(TYPE);
    } finally {
      await c.close();
    }
  });
});

describe('every answer of the core ends as one of ours', () => {
  const run = async (res: { status: number; body: string } | Error) => forwardUpload(streamed(['x']).request, target(async () => { if (res instanceof Error) throw res; return res; }));
  it('a 201 without a usable id is a failure, not a redirect to nowhere', async () => {
    expect(await run(said(201, { import: { id: '../x' } }))).toEqual({ ok: false, status: 502, code: 'bad_answer' });
    expect(await run(said(201, {}))).toEqual({ ok: false, status: 502, code: 'bad_answer' });
    expect(await run(said(201, '<html>'))).toEqual({ ok: false, status: 502, code: 'bad_answer' });
  });
  it('an error keeps the core\'s status and its code, never its words', async () => {
    expect(await run(said(413, { error: { code: 'too_many_files', message: 'secret detail /Users/alex' } }))).toEqual({ ok: false, status: 413, code: 'too_many_files' });
    expect(await run(said(429, { error: { code: 'too_much_staged', message: 'x' } }))).toEqual({ ok: false, status: 429, code: 'too_much_staged' });
    expect(await run(said(403, { error: { code: 'not_yours', message: 'x' } }))).toEqual({ ok: false, status: 403, code: 'not_yours' });
    expect(await run(said(408, { error: { code: 'upload_stalled', message: 'x' } }))).toEqual({ ok: false, status: 408, code: 'upload_stalled' });
  });
});

