// POST /import/upload: the one call of the browser that is not made by the server for it. A folder or a zip is up to 200 MB, so the body is never read here: the same
// stream goes on to the core's POST /api/imports, half-duplex, with the session's one cookie and the request's own Origin. The core judges both and the size.
// What comes back is only a status and the core's own code (never its words): JSON for the upload screen, or a redirect for a plain form post.
import { errorCodeFor, isImportId } from '../import.ts';
import type { Post } from './import-post.ts';

export interface UploadTarget {
  baseUrl: string;
  /** `name=value`: the session cookie, alone. */
  cookie: string;
  /** One POST with a streamed body (import-post.ts). */
  post: Post;
}
export type UploadResult = { ok: true; id: string } | { ok: false; status: number; code: string };

/** 200 MB, and a little for the form around the files: past it the core answers 413 at once, so the request is not even sent. */
const TOO_BIG = 200 * 1024 * 1024 + 64 * 1024;
const WORD = /^[a-z][a-z_]{0,39}$/;

const fail = (status: number, code: string): UploadResult => ({ ok: false, status, code });

/** The most of a refused upload that is read and dropped before the answer is given: all of what may be sent (200 MB). */
const DRAIN_MAX = TOO_BIG;
/** When the length said at the start is already too much: only this much is read before the answer goes (the browser's own check keeps this rare). */
/** Reading on has its own bound: 30 seconds without a chunk, or 2 minutes in all. */
const BOUND = { idleMs: 30_000, totalMs: 120_000 };
const DRAIN_BIG = 16 * 1024 * 1024;

/**
 * Reads what is left of a body and drops it, up to `cap` bytes; past that the connection is let go. A refused upload is answered only AFTER this: a web server that answers
 * while the browser is still sending resets the connection under its own answer (some systems then lose the answer, and the person sees "the connection dropped"
 * instead of why). Reading on is cheap (nothing is kept), and the browser is given the answer on a connection that ended normally.
 */
export async function discard(reader: ReadableStreamDefaultReader<Uint8Array>, cap: number, bound: { idleMs: number; totalMs: number } = BOUND): Promise<void> {
  let left = cap;
  let over = false;
  const total = setTimeout(() => {
    over = true;
    void reader.cancel().catch(() => {});
  }, bound.totalMs);
  try {
    for (;;) {
      // a browser that has gone quiet is let go after 30 seconds without a chunk
      let idle: ReturnType<typeof setTimeout> | undefined;
      const quiet = new Promise<'idle'>((ok) => (idle = setTimeout(() => ok('idle'), bound.idleMs)));
      const r = await Promise.race([reader.read(), quiet]).finally(() => clearTimeout(idle));
      if (r === 'idle') return void (await reader.cancel().catch(() => {}));
      if (r.done || over) return;
      left -= r.value.byteLength;
      if (left < 0) return void (await reader.cancel().catch(() => {}));
    }
  } catch {
    /* the browser went away: nothing left to read */
  } finally {
    clearTimeout(total);
  }
}

/**
 * The browser's body, given to the core one chunk at a time as it asks (nothing is read ahead, so nothing is kept). The core answers early and hangs up on an upload it
 * refuses; its client then cancels the body it was given, and a cancel of the web server's own request body would tear down the browser's connection before it has read
 * the answer. So the cancel goes no further: `drop` reads what is left and drops it, and the caller awaits it before it answers.
 */
function passOn(body: ReadableStream<Uint8Array>, cap: number): { stream: ReadableStream<Uint8Array>; drop: () => Promise<void> } {
  const reader = body.getReader();
  let dropped: Promise<void> | null = null;
  const drop = (): Promise<void> => (dropped ??= discard(reader, cap));
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        try {
          const r = await reader.read();
          if (r.done) c.close();
          else c.enqueue(r.value);
        } catch (e) {
          c.error(e);
        }
      },
      cancel() {
        void drop();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, drop };
}

export async function forwardUpload(request: Request, t: UploadTarget, cap = DRAIN_MAX): Promise<UploadResult> {
  const type = request.headers.get('content-type') ?? '';
  const refuse = async (status: number, code: string, cap: number): Promise<UploadResult> => {
    if (request.body) await discard(request.body.getReader(), cap);
    return fail(status, code);
  };
  if (!/^multipart\/form-data;\s*boundary=/i.test(type) || !request.body) return refuse(415, 'unsupported_media_type', DRAIN_BIG);
  const length = request.headers.get('content-length');
  if (length !== null && /^\d{1,15}$/.test(length) && Number(length) > TOO_BIG) return refuse(413, 'too_large', DRAIN_BIG);
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': type, cookie: t.cookie };
  const origin = request.headers.get('origin');
  if (origin) headers.origin = origin; // the browser's own, unchanged: the core is the one that judges it
  if (length !== null && /^\d{1,15}$/.test(length)) headers['content-length'] = length;
  const { stream, drop } = passOn(request.body, cap);
  let res: { status: number; body: string };
  try {
    res = await t.post(new URL('/api/imports', t.baseUrl), { headers, body: stream });
  } catch (e) {
    await drop();
    return (e as { code?: string }).code === 'check_timeout' ? fail(504, 'check_timeout') : fail(502, 'unavailable');
  }
  // an answer that is not "made" means the core did not need the rest of what is coming: it is read and dropped, and only then is the answer given on
  if (res.status !== 201) await drop();
  let body: unknown = null;
  try {
    body = JSON.parse(res.body);
  } catch {
    /* not JSON: a gateway's page */
  }
  if (res.status === 201) {
    const id = (body as { import?: { id?: unknown } } | null)?.import?.id;
    return isImportId(id) ? { ok: true, id } : fail(502, 'bad_answer');
  }
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  return fail(res.status, typeof code === 'string' && WORD.test(code) ? code : res.status >= 500 && res.status !== 502 && res.status !== 503 && res.status !== 504 ? 'server_error' : 'unavailable');
}

/** The upload screen asks for JSON; a plain form post (no scripts) does not. */
export const wantsJson = (request: Request): boolean => /\bapplication\/json\b/i.test(request.headers.get('accept') ?? '');

const NO_STORE = { 'cache-control': 'private, no-store' };
const redirect = (to: string): Response => new Response(null, { status: 303, headers: { location: to, ...NO_STORE } });

/** 201 { id } or the core's status and { error: code } for the upload screen; a redirect to the import, or back to /import with one of our own codes, for a form post. */
export function answerUpload(r: UploadResult, json: boolean): Response {
  if (r.ok) return json ? Response.json({ id: r.id }, { status: 201, headers: NO_STORE }) : redirect(`/import/${r.id}`);
  if (json) return Response.json({ error: r.code }, { status: r.status, headers: NO_STORE });
  return r.status === 401 ? redirect('/sign-in') : redirect(`/import?error=${errorCodeFor(r.status, r.code)}`);
}

/** No session: the body is read and dropped (bounded, as for a refusal) and only then is the answer given. */
export async function refuseUnsigned(request: Request, json: boolean): Promise<Response> {
  if (request.body) await discard(request.body.getReader(), DRAIN_BIG);
  return answerUpload({ ok: false, status: 401, code: 'unauthenticated' }, json);
}
