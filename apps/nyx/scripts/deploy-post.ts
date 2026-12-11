// The probe POST of scripts/deploy-check.ts.
//
// A probe that expects the edge's own 413 must see that 413, never infer it: an edge that refuses a body answers and closes while the body may
// still be on its way, and the close (a reset, through a proxy in front) can reach this side before the answer is read. So:
// - `expectContinue`: the body is sent only when the server asks for it (100 Continue), or after a second without an answer. An edge that refuses
//   the declared length answers 413 before any of the body is sent, so nothing is left unread to reset the connection. An edge without the cap
//   asks for the body, and the probe gets whatever the app behind it answers.
// - `retries`: a connection error before any answer (a reset, EPIPE, a hang-up) is tried again; an error is never taken as an answer.
import http from 'node:http';
import https from 'node:https';

export interface PostOptions { chunked?: boolean; headers?: Record<string, string>; expectContinue?: boolean; retries?: number }

/** POST `size` zero bytes and resolve with the first answer. A server may answer and hang up before the body is all sent: that is still its answer. */
export async function post(url: string, size: number, o: PostOptions = {}): Promise<{ status: number; body: string }> {
  for (let attempt = 0; ; attempt++) {
    try { return await once(url, size, o); } catch (e) { if (attempt >= (o.retries ?? 0)) throw e; }
  }
}

/** `chunked`: no Content-Length, so the edge can only cut the body as it reads it. */
function once(url: string, size: number, o: PostOptions): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers: Record<string, string> = { 'content-type': 'application/octet-stream', ...o.headers, ...(o.chunked ? {} : { 'content-length': String(size) }), ...(o.expectContinue ? { expect: '100-continue' } : {}) };
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', headers }, (r) => {
      let b = '';
      r.setEncoding('utf8');
      r.on('data', (c) => { if (b.length < 4096) b += c; });
      r.on('end', () => { resolve({ status: r.statusCode!, body: b }); req.destroy(); });
      r.on('error', () => resolve({ status: r.statusCode!, body: b }));
    });
    let answered = false, started = false;
    req.on('response', () => { answered = true; clearTimeout(wait); });
    req.on('error', (e) => { if (!answered) reject(e); });
    req.setTimeout(30_000, () => req.destroy(new Error('no answer in 30 s')));
    const chunk = Buffer.alloc(64 * 1024);
    let sent = 0;
    const pump = () => {
      started = true;
      while (sent < size && !req.destroyed && !answered) {
        const n = Math.min(chunk.length, size - sent); sent += n;
        if (!req.write(chunk.subarray(0, n))) return void req.once('drain', pump);
      }
      if (!req.destroyed && !answered) req.end();
    };
    const go = () => { if (!started && !answered) pump(); };
    // without a 100 Continue (a proxy that does not pass it on) the body goes after a second, as curl does
    // (setImmediate: an answer that is already waiting to be read is read first)
    const wait = o.expectContinue ? setTimeout(() => setImmediate(go), 1000) : undefined;
    if (o.expectContinue) { req.on('continue', () => { clearTimeout(wait); go(); }); req.flushHeaders(); } else pump();
  });
}
