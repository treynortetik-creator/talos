// One POST with a streamed body, made with node's own http client (not fetch): a core that refuses an upload answers at once and hangs up on the rest of it, and fetch
// then rejects even though the answer arrived. Here an answer that arrived is the result, whatever happens to the connection after it. The body is piped, never read into memory.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

export interface Post {
  (url: URL, o: { headers: Record<string, string>; body: ReadableStream<Uint8Array> }): Promise<{ status: number; body: string }>;
}

/** The most of an answer that is kept: a code and a few words. */
const KEEP = 64 * 1024;

/** The core may take long to check the notes, but not forever: this long after the last byte is the end (the person is told, and may try again). */
const DEADLINE_MS = 5 * 60_000;

export const makePost = (deadlineMs: number): Post => (url, { headers, body }) =>
  new Promise((ok, fail) => {
    const source = Readable.fromWeb(body as never);
    let answered = false;
    const req = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', headers, agent: false }, (res) => {
      answered = true;
      // what it said is all that matters now: no more of the body is sent
      source.unpipe(req);
      source.destroy();
      const parts: Buffer[] = [];
      let n = 0;
      res.on('data', (c: Buffer) => {
        n += c.length;
        if (n <= KEEP) parts.push(c);
      });
      const done = (): void => {
        ok({ status: res.statusCode ?? 502, body: Buffer.concat(parts).toString('utf8') });
        req.destroy();
      };
      res.on('end', done);
      res.on('error', done);
      res.on('aborted', done);
    });
    // a failure before any answer is the caller's to word; one after it changes nothing
    req.on('error', (e) => {
      if (!answered) fail(e);
    });
    source.on('error', (e) => {
      if (!answered) {
        req.destroy();
        fail(e);
      }
    });
    // from the last byte sent: the core's answer is waited for this long
    source.on('end', () => {
      const t = setTimeout(() => {
        if (answered) return;
        answered = true;
        req.destroy();
        fail(Object.assign(new Error('the core did not answer in time'), { code: 'check_timeout' }));
      }, deadlineMs);
      req.once('close', () => clearTimeout(t));
    });
    source.pipe(req);
  });

export const nodePost: Post = makePost(DEADLINE_MS);
