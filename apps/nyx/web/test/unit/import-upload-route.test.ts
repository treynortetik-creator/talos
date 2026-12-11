// POST /import/upload: the browser's folder or zip goes through the web app to the core's POST /api/imports as a STREAM (never read into memory), with the
// session's one cookie and the request's own Origin. What the core answers becomes JSON for the upload screen, or a redirect for a plain form post.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { answerUpload, discard, forwardUpload, refuseUnsigned, wantsJson } from '../../src/lib/server/import-upload.ts';
import { makePost, nodePost, type Post } from '../../src/lib/server/import-post.ts';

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

  it('a chunk is given to the core only when the core asks (no buffering, however large the upload)', async () => {
    const { request, state } = streamed(['one', 'two', 'three']);
    let afterFirst = -1;
    await forwardUpload(request, target(async (_u, o) => {
      await o.body.getReader().read();
      afterFirst = state.pulls;
      return made;
    }));
    expect(afterFirst).toBe(1);
    expect(state.pulls).toBe(1); // the rest was never asked for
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

  it('never reads the body itself', async () => {
    const { request } = streamed(['x']);
    for (const m of ['text', 'formData', 'arrayBuffer', 'blob', 'json'] as const) (request as unknown as Record<string, unknown>)[m] = () => { throw new Error(`read with ${m}`); };
    await expect(forwardUpload(request, target(async () => made))).resolves.toEqual({ ok: true, id: ID });
  });

  it('passes on the length when the browser said it, for the core\'s early 413', async () => {
    const { request } = streamed(['x'], { 'content-type': TYPE, origin: 'http://localhost:44942', 'content-length': '1234' });
    let h: Record<string, string> = {};
    await forwardUpload(request, target(async (_u, o) => { h = o.headers; return made; }));
    expect(h['content-length']).toBe('1234');
  });

  it('sends no Origin when the browser sent none (the core refuses that itself)', async () => {
    const { request } = streamed(['x'], { 'content-type': TYPE });
    let h: Record<string, string> = {};
    await forwardUpload(request, target(async (_u, o) => { h = o.headers; return made; }));
    expect('origin' in h).toBe(false);
  });
});

describe('a core that answers early and stops reading (as it does for a refused upload)', () => {
  it('what is left of the browser\'s body is read and dropped, so its connection is not torn down under the answer it has not yet read', async () => {
    const { request, state } = streamed(['one', 'two', 'three', 'four']);
    const r = await forwardUpload(request, target(async (_u, o) => {
      const reader = o.body.getReader();
      await reader.read(); // the core read one chunk, then answered and hung up
      await reader.cancel(new Error('other side closed'));
      return said(413, { error: { code: 'too_large', message: 'x' } });
    }));
    expect(r).toEqual({ ok: false, status: 413, code: 'too_large' });
    expect(state.pulls).toBeGreaterThanOrEqual(5); // every chunk and the end were asked for, none kept, BEFORE the answer was given (a web server that answers while the browser is still sending resets the connection under the answer)
  });
  it('a refusal that leaves the stream open is also dropped, not left stalled', async () => {
    const { request, state } = streamed(['one', 'two', 'three']);
    await forwardUpload(request, target(async () => said(403, { error: { code: 'not_yours', message: 'x' } })));
    expect(state.pulls).toBeGreaterThanOrEqual(4);
  });
  it('only up to a cap: past it the connection is let go', async () => {
    let cancelled = false;
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(enc.encode('x'.repeat(1024))); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
    const request = new Request('http://localhost:44942/import/upload', { method: 'POST', headers: { 'content-type': TYPE, origin: 'http://localhost:44942' }, body, duplex: 'half' } as RequestInit);
    await forwardUpload(request, target(async () => said(413, { error: { code: 'too_large', message: 'x' } })), 10 * 1024);
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });
  it('a successful answer drops nothing: the core read what it needed', async () => {
    const { request, state } = streamed(['one', 'two']);
    await forwardUpload(request, target(async () => made));
    expect(state.pulls).toBe(0);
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

  it('a core that is not there at all is 502 unavailable', async () => {
    const c = await core(() => {});
    const url = c.url;
    await c.close();
    const { request } = big(1);
    expect(await forwardUpload(request, { baseUrl: url, cookie: 'nyx_dev=s', post: nodePost })).toEqual({ ok: false, status: 502, code: 'unavailable' });
  });

  it('a core that drops the connection with no answer is 502 unavailable', async () => {
    const c = await core((req) => req.socket.destroy());
    try {
      const { request } = big(1);
      expect(await forwardUpload(request, { baseUrl: c.url, cookie: 'nyx_dev=s', post: nodePost })).toEqual({ ok: false, status: 502, code: 'unavailable' });
    } finally {
      await c.close();
    }
  });

  it('is never read ahead: the core not reading means the body is not pulled', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((ok) => (release = ok));
    const c = await core((req, res) => {
      req.pause();
      void gate.then(() => {
        req.resume();
        req.on('end', () => {
          res.writeHead(201, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ import: { id: ID } }));
        });
      });
    });
    try {
      const { request, state } = big(200);
      const pending = forwardUpload(request, { baseUrl: c.url, cookie: 'nyx_dev=s', post: nodePost });
      await vi.waitFor(() => expect(state.sent).toBeGreaterThan(0));
      const stalledAt = state.sent;
      expect(stalledAt).toBeLessThan(150 * 1024 * 1024); // buffers of the sockets, not the upload
      release();
      expect(await pending).toEqual({ ok: true, id: ID });
      expect(state.sent).toBe(200 * 1024 * 1024);
    } finally {
      await c.close();
    }
  });
});

describe('what is refused here, with the core never asked', () => {
  it('a body that is not multipart is 415, after what was sent is read and dropped', async () => {
    const { request, state } = streamed(['x', 'y'], { 'content-type': 'application/json', origin: 'http://localhost:44942' });
    let asked = false;
    const r = await forwardUpload(request, target(async () => { asked = true; return made; }));
    expect(r).toEqual({ ok: false, status: 415, code: 'unsupported_media_type' });
    expect(asked).toBe(false);
    expect(state.pulls).toBeGreaterThanOrEqual(3);
  });
  it('a length over 200 MB (and a little for the form) is 413 too_large', async () => {
    const { request } = streamed(['x'], { 'content-type': TYPE, origin: 'http://localhost:44942', 'content-length': String(200 * 1024 * 1024 + 70_000) });
    let asked = false;
    const r = await forwardUpload(request, target(async () => { asked = true; return made; }));
    expect(r).toEqual({ ok: false, status: 413, code: 'too_large' });
    expect(asked).toBe(false);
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
  it('an answer with no code, or a code that is not a plain word, has none', async () => {
    expect(await run(said(502, 'gateway'))).toEqual({ ok: false, status: 502, code: 'unavailable' });
    expect(await run(said(500, { error: { code: '<script>', message: 'x' } }))).toEqual({ ok: false, status: 500, code: 'server_error' });
  });
  it('the core not reachable at all is 502 unavailable', async () => {
    expect(await run(new TypeError('fetch failed'))).toEqual({ ok: false, status: 502, code: 'unavailable' });
  });
  it('signed out at the core is 401', async () => {
    expect(await run(said(401, { error: { code: 'unauthenticated', message: 'x' } }))).toEqual({ ok: false, status: 401, code: 'unauthenticated' });
  });
});

describe('the answer to the browser', () => {
  const ok = { ok: true, id: ID } as const;
  it('JSON for the upload screen: 201 { id }', async () => {
    const r = answerUpload(ok, true);
    expect(r.status).toBe(201);
    expect(await r.json()).toEqual({ id: ID });
  });
  it('JSON error: the core\'s status and { error: code }, nothing else', async () => {
    const r = answerUpload({ ok: false, status: 413, code: 'too_large' }, true);
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ error: 'too_large' });
    expect(r.headers.get('content-type')).toMatch(/application\/json/);
  });
  it('a plain form post: 303 to the import, or back to /import with our own code', () => {
    const good = answerUpload(ok, false);
    expect([good.status, good.headers.get('location')]).toEqual([303, `/import/${ID}`]);
    const bad = answerUpload({ ok: false, status: 429, code: 'too_many_imports' }, false);
    expect([bad.status, bad.headers.get('location')]).toEqual([303, '/import?error=too_many_imports']);
    expect(answerUpload({ ok: false, status: 413, code: 'too_large' }, false).headers.get('location')).toBe('/import?error=too_large');
    expect(answerUpload({ ok: false, status: 502, code: 'unavailable' }, false).headers.get('location')).toBe('/import?error=other');
  });
  it('a plain form post that is signed out goes to sign in', () => {
    const r = answerUpload({ ok: false, status: 401, code: 'unauthenticated' }, false);
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toMatch(/^\/sign-in/);
  });
  it('is never cached', () => {
    expect(answerUpload(ok, true).headers.get('cache-control')).toBe('private, no-store');
  });
  it('wantsJson: the upload screen asks for it; a form post does not', () => {
    expect(wantsJson(new Request('http://x/', { headers: { accept: 'application/json' } }))).toBe(true);
    expect(wantsJson(new Request('http://x/', { headers: { accept: 'text/html,application/xhtml+xml' } }))).toBe(false);
    expect(wantsJson(new Request('http://x/'))).toBe(false);
  });
});

describe('what is read and dropped has its own bound: 30 s without a chunk, or 2 minutes in all (fake timers, no waiting)', () => {
  /** A body that gives `n` chunks and then never another (the browser went quiet), or keeps giving them forever. */
  const quiet = (n: number) => {
    const state = { given: 0, cancelled: false };
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (state.given < n) { state.given++; c.enqueue(new Uint8Array(10)); return; } return new Promise(() => {}); }, cancel() { state.cancelled = true; } }, { highWaterMark: 0 });
    return { state, reader: body.getReader() };
  };
  it('30 s with no chunk lets the connection go', async () => {
    vi.useFakeTimers();
    try {
      const { state, reader } = quiet(2);
      const done = discard(reader, 1e9);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(state.cancelled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(state.cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('a chunk that keeps coming resets the idle clock, but 2 minutes is the end', async () => {
    vi.useFakeTimers();
    try {
      const state = { cancelled: false };
      const body = new ReadableStream<Uint8Array>({ async pull(c) { await new Promise((ok) => setTimeout(ok, 10_000)); c.enqueue(new Uint8Array(1)); }, cancel() { state.cancelled = true; } }, { highWaterMark: 0 });
      const done = discard(body.getReader(), 1e9);
      await vi.advanceTimersByTimeAsync(119_000);
      expect(state.cancelled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await done;
      expect(state.cancelled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('a body that ends in time is simply read to its end', async () => {
    const { request } = streamed(['a', 'b']);
    await discard(request.body!.getReader(), 1e9);
  });
});

describe('a signed-out upload is answered after its body is read and dropped (bounded), as a refusal is', () => {
  it('401 only after the chunks were asked for', async () => {
    const { request, state } = streamed(['a', 'b', 'c']);
    const r = await refuseUnsigned(request, true);
    expect(r.status).toBe(401);
    expect(state.pulls).toBeGreaterThanOrEqual(4);
  });
  it('a form post goes to sign in the same way', async () => {
    const { request } = streamed(['a']);
    expect((await refuseUnsigned(request, false)).headers.get('location')).toMatch(/^\/sign-in/);
  });
});

describe('the core never answering (node:http, fake timers): 5 minutes after the last byte is the end', () => {
  it('rejects with check_timeout at 5 minutes, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const got = { end: () => {} };
    const ended = new Promise<void>((ok) => (got.end = ok));
    const server = http.createServer((req) => { req.resume(); req.on('end', () => got.end()); /* and never answers */ });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    try {
      const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/imports`);
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(100)); c.close(); } });
      let outcome: unknown = 'pending';
      void makePost(5 * 60_000)(url, { headers: { 'content-type': 'x' }, body }).then((v) => (outcome = v), (e) => (outcome = e));
      await ended;
      await new Promise((ok) => setImmediate(ok));
      await new Promise((ok) => setImmediate(ok));
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(1);
      await new Promise((ok) => setImmediate(ok));
      expect((outcome as { code?: string }).code).toBe('check_timeout');
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      server.close();
    }
  });
  it('forwardUpload says 504 check_timeout, and our line for it', async () => {
    const { request } = streamed(['x']);
    const r = await forwardUpload(request, target(async () => { throw Object.assign(new Error('timeout'), { code: 'check_timeout' }); }));
    expect(r).toEqual({ ok: false, status: 504, code: 'check_timeout' });
    expect(answerUpload(r, false).headers.get('location')).toBe('/import?error=check_timeout');
  });
});
